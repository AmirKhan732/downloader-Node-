import express from "express";
import cors from "cors";
import { spawn } from "child_process";
import { mkdtemp, readdir, rm } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import crypto from "crypto";
import { resolveUser } from "./src/firebaseAdmin.js";
import { baseArgs, buildFormatArgs, runYtdlp } from "./src/ytdlp.js";

const PORT = process.env.PORT || 5001;
const YTDLP = process.env.YTDLP_PATH || "yt-dlp";
const app = express();

app.use(cors());
app.use(express.json());

const isPrivateHost = (h) => {
  if (
    h === "localhost" ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    h.includes(":")
  )
    return true;
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return (
    a === 10 ||
    a === 127 ||
    a === 0 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
};

const isValidUrl = (raw) => {
  try {
    const parsed = new URL(raw);
    return (
      ["http:", "https:"].includes(parsed.protocol) &&
      !isPrivateHost(parsed.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
};

// ---- Download jobs (in-memory) ----
const jobs = new Map();

const dropJob = async (id) => {
  const job = jobs.get(id);
  if (!job) return;
  jobs.delete(id);
  await rm(job.tempDir, { recursive: true, force: true }).catch(() => {});
};

const runJob = (id, job, args, totalStages) => {
  const child = spawn(YTDLP, args, { windowsHide: true });
  let buf = "";
  let stage = 0;
  let stderr = "";

  const timer = setTimeout(() => child.kill(), 10 * 60_000);

  const handleLine = (line) => {
    if (line.includes("[download] Destination:")) {
      stage += 1;
      job.phase = "downloading";
      return;
    }
    const m = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
    if (m) {
      if (stage === 0) stage = 1;
      const pct = parseFloat(m[1]);
      const overall = ((stage - 1 + pct / 100) / totalStages) * 100;
      job.percent = Math.max(job.percent, Math.min(99, Math.round(overall)));
      return;
    }
    if (/^\[(Merger|ExtractAudio|VideoConvertor|Fixup\w*)\]/.test(line)) {
      job.phase = "processing";
      job.percent = Math.max(job.percent, 99);
    }
  };

  child.stdout.on("data", (chunk) => {
    buf += chunk.toString();
    const lines = buf.split(/[\r\n]+/);
    buf = lines.pop();
    lines.forEach(handleLine);
  });

  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk.toString()).slice(-500);
  });

  child.on("error", (err) => {
    clearTimeout(timer);
    job.status = "error";
    job.error = err.message;
  });

   child.on("close", async (code) => {
     clearTimeout(timer);
     if (job.status === "error") return;
     try {
       if (code !== 0) throw new Error(stderr.trim() || "Download failed");
       const files = await readdir(job.tempDir);
       if (!files.length) throw new Error("No file produced");
       if (files.some((f) => /\.f\d+\./.test(f)))
         throw new Error(
           "ffmpeg not found - video and audio could not be merged",
         );
       job.file = path.join(job.tempDir, files[0]);
       job.percent = 100;
       job.status = "done";
     } catch (err) {
       console.error("download error:", err.message);
       job.status = "error";
       job.error = err.message;
     }
   });
  setTimeout(() => dropJob(id), 30 * 60_000).unref();
};

// 1. User Endpoint (kept for compatibility — no plan gating)
app.get("/api/me", async (req, res) => {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  const user = await resolveUser(token);
  res.json(user);
});

// 2. Video Metadata Endpoint
app.post("/api/info", async (req, res) => {
  const { url } = req.body || {};
  if (!isValidUrl(url))
    return res
      .status(400)
      .json({ error: "Provide a valid public http(s) URL" });

  try {
    const raw = await runYtdlp(
      [...baseArgs(), "-J", "--skip-download", "--", url],
      60_000,
    );
    const info = JSON.parse(raw);
    const heights = [
      ...new Set(
        (info.formats || [])
          .filter((f) => f.vcodec && f.vcodec !== "none" && f.height)
          .map((f) => f.height),
      ),
    ].sort((a, b) => b - a);

    res.json({
      title: info.title,
      thumbnail: info.thumbnail,
      duration: info.duration,
      site: info.extractor_key,
      heights,
    });
  } catch (err) {
    console.error("info error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// 3a. Start a download job
app.post("/api/download/start", async (req, res) => {
  const { url, type = "video" } = req.body || {};
  const height = parseInt(req.body?.height, 10);

  if (!isValidUrl(url)) return res.status(400).json({ error: "Invalid URL" });

  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  await resolveUser(token); // optional, for logging

  const tempDir = await mkdtemp(path.join(tmpdir(), "vd-"));
  const outTemplate = path.join(tempDir, "%(title).80s.%(ext)s");
  const formatArgs = buildFormatArgs(type, height, true);

  const id = crypto.randomUUID();
  const job = {
    status: "running",
    phase: "downloading",
    percent: 0,
    error: null,
    file: null,
    tempDir,
  };
  jobs.set(id, job);

  console.log(
    `download:`,
    type,
    Number.isInteger(height) ? `${height}p` : "best",
    url,
  );

  runJob(
    id,
    job,
    [
      ...baseArgs(),
      ...formatArgs,
      "--windows-filenames",
      "--newline",
      "-o",
      outTemplate,
      "--",
      url,
    ],
    type === "audio" ? 1 : 2,
  );

  res.json({ id });
});

// 3b. Poll progress
app.get("/api/download/progress/:id", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Job not found" });
  res.json({
    status: job.status,
    phase: job.phase,
    percent: job.percent,
    error: job.error,
  });
});

// 3c. Fetch finished file
app.get("/api/download/file/:id", (req, res) => {
  const { id } = req.params;
  const job = jobs.get(id);
  if (!job || job.status !== "done")
    return res.status(404).json({ error: "File not ready" });
  res.download(job.file, path.basename(job.file), () => dropJob(id));
});

const server = app.listen(PORT, () =>
  console.log(`Backend running on http://localhost:${PORT}`),
);
server.on("error", (err) => {
  console.error("Failed to start:", err.message);
  process.exit(1);
});
