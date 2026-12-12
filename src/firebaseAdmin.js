import { readFileSync } from 'fs';
import { initializeApp, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';

const serviceAccount = JSON.parse(
  readFileSync(new URL('../serviceAccountKey.json', import.meta.url), 'utf8')
);

initializeApp({ credential: cert(serviceAccount) });

const authAdmin = getAuth();
export const db = getFirestore();

export async function resolveUser(token) {
  if (!token) return { uid: null, email: null, plan: 'free' };

  try {
    const decoded = await authAdmin.verifyIdToken(token);
    const userRef = db.collection('users').doc(decoded.uid);
    const snap = await userRef.get();

    if (!snap.exists) {
      await userRef.set({
        email: decoded.email || null,
        plan: 'free',
        createdAt: FieldValue.serverTimestamp(),
      });
      return { uid: decoded.uid, email: decoded.email, plan: 'free' };
    }

    const { plan } = snap.data();
    return {
      uid: decoded.uid,
      email: decoded.email,
      plan: plan === 'pro' ? 'pro' : 'free',
    };
  } catch (err) {
    console.warn('Token verification failed:', err.message);
    return { uid: null, email: null, plan: 'free' };
  }
}