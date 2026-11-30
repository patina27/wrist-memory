const HEX_CHARS = "0123456789abcdef";

export function toHex(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    out += HEX_CHARS[(b >> 4) & 0x0f] + HEX_CHARS[b & 0x0f];
  }
  return out;
}

export async function sha256Hex(
  data: ArrayBuffer | Uint8Array | string
): Promise<string> {
  const bytes =
    typeof data === "string"
      ? new TextEncoder().encode(data)
      : data instanceof Uint8Array
        ? data
        : new Uint8Array(data);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return toHex(digest);
}

export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function generateWatchToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `pwr_${toHex(bytes)}`;
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

export async function signAudioChunkPath(
  secret: string,
  sessionId: string,
  seq: number,
  expiresAtSec: number
): Promise<string> {
  const key = await importHmacKey(secret);
  const payload = `${sessionId}:${seq}:${expiresAtSec}`;
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(payload)
  );
  return toHex(sig);
}

export async function verifyAudioChunkSignature(
  secret: string,
  sessionId: string,
  seq: number,
  expiresAtSec: number,
  signature: string,
  nowSec: number = Math.floor(Date.now() / 1000)
): Promise<boolean> {
  if (!Number.isFinite(expiresAtSec) || expiresAtSec < nowSec) {
    return false;
  }
  const expected = await signAudioChunkPath(
    secret,
    sessionId,
    seq,
    expiresAtSec
  );
  return timingSafeEqual(expected, signature.toLowerCase());
}

export async function buildSignedAudioUrl(
  baseUrl: string,
  secret: string,
  sessionId: string,
  seq: number,
  ttlSeconds = 3600
): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const sig = await signAudioChunkPath(secret, sessionId, seq, exp);
  const trimmed = baseUrl.replace(/\/+$/, "");
  return `${trimmed}/v1/sessions/${encodeURIComponent(sessionId)}/audio/${seq}?exp=${exp}&sig=${sig}`;
}
