import "server-only";
import { AwsClient } from "aws4fetch";

// Cloudflare R2 holds the bytes of every upload; Supabase keeps the rows (and RLS on them).
// R2 has no idea who is signed in, so these keys never reach the browser: the server checks the
// owner (or that the row came back from an RLS-filtered query) and hands out presigned URLs.

let client: { aws: AwsClient; base: string } | null = null;

function r2() {
  if (client) return client;
  const accountId = process.env.R2_ACCOUNT_ID;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
  const bucket = process.env.R2_BUCKET;
  if (!accountId || !accessKeyId || !secretAccessKey || !bucket) {
    throw new Error("Missing R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY or R2_BUCKET (see .env.example).");
  }
  client = {
    aws: new AwsClient({ accessKeyId, secretAccessKey, service: "s3", region: "auto" }),
    base: `https://${accountId}.r2.cloudflarestorage.com/${bucket}`,
  };
  return client;
}

/** Keys are "<uuid>/<name>" or "<uuid>/_v/<variant>"; each segment is encoded on its own. */
function objectUrl(key: string) {
  return new URL(`${r2().base}/${key.split("/").map(encodeURIComponent).join("/")}`);
}

/** A URL anyone holding it can use for `method` until it expires (at most 7 days). */
async function presign(key: string, method: "GET" | "PUT", seconds: number, query: Record<string, string> = {}) {
  const url = objectUrl(key);
  for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
  url.searchParams.set("X-Amz-Expires", String(seconds));
  const signed = await r2().aws.sign(url, { method, aws: { signQuery: true } });
  return signed.url;
}

/** Content-Disposition that keeps any file name: an ASCII fallback, then the exact UTF-8 name. */
function attachment(name: string) {
  const ascii = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "") // "ção" → "cao", not "c_a_o"
    .replace(/[^\x20-\x7e]|["\\]/g, "_");
  // RFC 5987 attr-chars: encodeURIComponent leaves ' ( ) * as is, and those aren't allowed.
  const exact = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${exact}`;
}

export function presignGet(key: string, seconds: number, downloadName?: string) {
  return presign(
    key,
    "GET",
    seconds,
    downloadName ? { "response-content-disposition": attachment(downloadName) } : {},
  );
}

/** The browser PUTs the file straight to R2 with this, so uploads never pass through Vercel. */
export function presignPut(key: string, seconds = 15 * 60) {
  return presign(key, "PUT", seconds);
}

async function send(
  key: string,
  init: RequestInit & { headers?: Record<string, string> },
  query: Record<string, string> = {},
) {
  const url = objectUrl(key);
  for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
  const response = await r2().aws.fetch(url, init);
  // 404 on delete means it's already gone, which is what was asked for.
  if (!response.ok && !(init.method === "DELETE" && response.status === 404)) {
    throw new Error(`R2 ${init.method} ${key} falhou (${response.status})`);
  }
  return response;
}

function xmlTag(xml: string, name: string) {
  return xml.match(new RegExp(`<${name}>([^<]*)</${name}>`))?.[1];
}

/** Starts a multipart upload. Headers set here are stored on the object, as a single PUT's are. */
export async function createMultipart(key: string, headers: Record<string, string>) {
  const response = await send(key, { method: "POST", headers }, { uploads: "" });
  const uploadId = xmlTag(await response.text(), "UploadId");
  if (!uploadId) throw new Error("R2 não abriu o upload");
  return uploadId;
}

/** Presigned PUT for one part (numbered from 1) of a multipart upload. */
export function presignPart(key: string, uploadId: string, partNumber: number, seconds: number) {
  return presign(key, "PUT", seconds, { partNumber: String(partNumber), uploadId });
}

/**
 * The parts R2 has received, read on the server so the browser never needs each part's ETag
 * (which the bucket's CORS rules would have to expose).
 */
async function listParts(key: string, uploadId: string) {
  const parts: { number: number; etag: string; size: number }[] = [];
  let marker = "0";
  for (;;) {
    const response = await send(key, { method: "GET" }, { uploadId, "part-number-marker": marker });
    const xml = await response.text();
    for (const [, block] of xml.matchAll(/<Part>([\s\S]*?)<\/Part>/g)) {
      parts.push({
        number: Number(xmlTag(block, "PartNumber")),
        etag: xmlTag(block, "ETag") ?? "",
        size: Number(xmlTag(block, "Size")),
      });
    }
    if (xmlTag(xml, "IsTruncated") !== "true") return parts;
    marker = xmlTag(xml, "NextPartNumberMarker") ?? "";
    if (!marker) return parts;
  }
}

/** Joins the received parts into the object. Refuses (and aborts) uploads over maxBytes. */
export async function completeMultipart(key: string, uploadId: string, expectedParts: number, maxBytes: number) {
  const parts = (await listParts(key, uploadId)).sort((a, b) => a.number - b.number);
  const total = parts.reduce((sum, part) => sum + part.size, 0);
  if (total > maxBytes) {
    await abortMultipart(key, uploadId);
    throw new Error("arquivo grande demais");
  }
  if (parts.length !== expectedParts) throw new Error("faltam partes do arquivo");
  // ETags come back from ListParts already XML-escaped, so they go back in as they are.
  const body = `<CompleteMultipartUpload>${parts
    .map((part) => `<Part><PartNumber>${part.number}</PartNumber><ETag>${part.etag}</ETag></Part>`)
    .join("")}</CompleteMultipartUpload>`;
  const response = await send(key, { method: "POST", body }, { uploadId });
  // Like S3, R2 may answer 200 and put the error in the body.
  const xml = await response.text();
  if (xml.includes("<Error>")) throw new Error(`R2 não juntou as partes (${xmlTag(xml, "Code") ?? "erro"})`);
}

/** Drops a multipart upload and the parts already sent. */
export async function abortMultipart(key: string, uploadId: string) {
  await send(key, { method: "DELETE" }, { uploadId });
}

export async function deleteObjects(keys: string[]) {
  await Promise.all(keys.map((key) => send(key, { method: "DELETE" })));
}

/** Server-side copy inside the bucket; the object never passes through here. */
export async function copyObject(from: string, to: string) {
  await send(to, {
    method: "PUT",
    headers: { "x-amz-copy-source": `/${process.env.R2_BUCKET}/${from.split("/").map(encodeURIComponent).join("/")}` },
  });
}

/** R2, like S3, has no rename: copy to the new key, then delete the old one. */
export async function moveObject(from: string, to: string) {
  await copyObject(from, to);
  await send(from, { method: "DELETE" });
}
