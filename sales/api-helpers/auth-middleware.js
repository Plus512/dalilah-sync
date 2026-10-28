import admin from 'firebase-admin';
import { readFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const serviceAccountPath = join(__dirname, '..', 'service-account.json');

let serviceAccount = null;
if (process.env.SERVICE_ACCOUNT_JSON) {
  try {
    serviceAccount = JSON.parse(process.env.SERVICE_ACCOUNT_JSON);
  } catch (envErr) {
    console.error('CRITICAL: Failed to parse process.env.SERVICE_ACCOUNT_JSON:', envErr.message);
  }
} else if (existsSync(serviceAccountPath)) {
  serviceAccount = JSON.parse(readFileSync(serviceAccountPath, 'utf8'));
}

if (!admin.apps.length && serviceAccount) {
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    projectId: serviceAccount.project_id
  });
} else if (!admin.apps.length) {
  console.error('CRITICAL: service-account.json and SERVICE_ACCOUNT_JSON env var are both missing');
}

export const adminDb = admin.apps.length ? admin.firestore() : null;
export const adminAuth = admin.apps.length ? admin.auth() : null;

/**
 * Verifies incoming request Firebase ID token and checks if user exists in /admins/{uid}
 * @param {import('express').Request} req 
 * @returns {Promise<{uid: string, email: string}>}
 */
export async function verifyAdmin(req) {
  const authHeader = req.headers.authorization || req.headers.Authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    const err = new Error('Unauthorized: Missing or invalid Authorization header');
    err.status = 401;
    throw err;
  }

  const idToken = authHeader.split('Bearer ')[1].trim();
  if (!idToken) {
    const err = new Error('Unauthorized: Empty Bearer token');
    err.status = 401;
    throw err;
  }

  if (!adminAuth || !adminDb) {
    const err = new Error('Server Error: Firebase Admin SDK not initialized');
    err.status = 500;
    throw err;
  }

  let decodedToken;
  try {
    decodedToken = await adminAuth.verifyIdToken(idToken);
  } catch (authErr) {
    const err = new Error('Unauthorized: Invalid ID Token');
    err.status = 401;
    throw err;
  }

  const uid = decodedToken.uid;
  const adminDoc = await adminDb.collection('admins').doc(uid).get();

  if (!adminDoc.exists) {
    const err = new Error('Forbidden: User is not an authorized admin');
    err.status = 403;
    throw err;
  }

  return {
    uid,
    email: decodedToken.email || ''
  };
}
