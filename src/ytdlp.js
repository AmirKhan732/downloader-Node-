import { spawn } from "child_process";

const YTDLP =
  process.env.YTDLP_PATH ||
  "C:\\Users\\HP\\AppData\\Local\\Microsoft\\WinGet\\Packages\\yt-dlp.yt-dlp_Microsoft.Winget.Source_8wekyb3d8bbwe\\yt-dlp.exe";
const FFMPEG =
  process.env.FFMPEG_PATH ||
  "C:\\Users\\HP\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\\ffmpeg-9.1-full_build\\bin";
const COOKIES = process.env.COOKIES_FILE;

export const baseArgs = () => [
  "--no-playlist",
  "--ffmpeg-location",
  FFMPEG,
  ...(COOKIES ? ["--cookies", COOKIES] : []),
];

export function runYtdlp(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const proc = spawn(YTDLP, args, { windowsHide: true });
    let stdout = "";
    let stderr = "";

    const timer = setTimeout(() => {
      proc.kill();
      reject(new Error("yt-dlp timed out"));
    }, timeoutMs);

    proc.stdout.on("data", (chunk) => (stdout += chunk));
    proc.stderr.on("data", (chunk) => (stderr += chunk));

    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(
        new Error(
          err.code === "ENOENT" ? `yt-dlp not found at: ${YTDLP}` : err.message,
        ),
      );
    });

    proc.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) return resolve(stdout);
      const lines = stderr.trim().split("\n");
      reject(
        new Error(lines[lines.length - 1] || `yt-dlp exited with code ${code}`),
      );
    });
  });
}

export function buildFormatArgs(type, height, isPro) {
  if (type === "audio") {
    return ["-x", "--audio-format", "mp3"];
  }
  if (Number.isInteger(height)) {
    const cap = isPro ? height : Math.min(height, 720);
    return [
      "-f",
      `bv*[height<=${cap}][ext=mp4]+ba[ext=m4a]/bv*[height<=${cap}]+ba/b[height<=${cap}]/b`,
      "--merge-output-format",
      "mp4",
    ];
  }
  return ["-f", "bv*+ba/b", "--merge-output-format", "mp4"];
}
