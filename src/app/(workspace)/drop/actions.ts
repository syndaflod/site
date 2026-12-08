"use server";

import { requireOwner } from "@/lib/supabase/server";
import {
  abortMultipart,
  completeMultipart,
  createMultipart,
  deleteObjects,
  presignPart,
  presignPut,
} from "@/lib/r2";
import { MAX_FILE_BYTES, PART_BYTES } from "@/lib/storage-limits";

// Server Actions are public endpoints: every one checks the owner again.

const FOLDER = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// What storageName() and the "_v/thumb.webp" variant names produce: no slashes, and never a
// bare "." or ".." (URLs would resolve those and point outside the folder).
const NAME = /^(_v\/)?[\w.-]{1,100}$/;
const DOTS = /(^|\/)\.{1,2}$/;

function checkFolder(folder: string, names: string[]) {
  if (!FOLDER.test(folder)) throw new Error("pasta inválida");
  if (names.length === 0 || names.length > 3 || names.some((name) => !NAME.test(name) || DOTS.test(name))) {
    throw new Error("nome inválido");
  }
  return names.map((name) => `${folder}/${name}`);
}

/** True when a saved row already uses this folder, so its objects must not be touched. */
async function folderTaken(supabase: Awaited<ReturnType<typeof requireOwner>>["supabase"], folder: string) {
  const { data, error } = await supabase.from("files").select("id").like("path", `${folder}/%`).limit(1);
  if (error) throw new Error(error.message);
  return (data?.length ?? 0) > 0;
}

/**
 * Presigned PUT URLs for the objects of one new upload. A PUT to R2 replaces whatever is at the
 * key, so folders that already belong to a saved file are refused (each upload picks a new uuid).
 */
export async function signUploads(folder: string, names: string[]) {
  const { supabase } = await requireOwner("/drop");
  const keys = checkFolder(folder, names);
  if (await folderTaken(supabase, folder)) throw new Error("pasta já usada");
  return Promise.all(keys.map(async (key) => ({ key, url: await presignPut(key) })));
}

const MIME = /^[\w.+-]{1,60}\/[\w.+-]{1,100}$/;
const UPLOAD_ID = /^[\w.~+/=-]{1,1024}$/;
// Same headers the browser sends with a single PUT.
const CACHE_CONTROL = "private, max-age=31536000, immutable";
// Part URLs are all signed up front; this leaves a slow 1 GB upload hours to finish.
const PART_URL_SECONDS = 12 * 60 * 60;

function checkUploadId(uploadId: string) {
  if (!UPLOAD_ID.test(uploadId)) throw new Error("upload inválido");
}

/** Opens a multipart upload for one file and signs a PUT URL for each of its parts. */
export async function startMultipart(folder: string, name: string, mime: string, size: number) {
  const { supabase } = await requireOwner("/drop");
  const [key] = checkFolder(folder, [name]);
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_FILE_BYTES) throw new Error("tamanho inválido");
  if (await folderTaken(supabase, folder)) throw new Error("pasta já usada");
  const uploadId = await createMultipart(key, {
    "content-type": MIME.test(mime) ? mime : "application/octet-stream",
    "cache-control": CACHE_CONTROL,
  });
  const count = Math.ceil(size / PART_BYTES);
  const urls = await Promise.all(
    Array.from({ length: count }, (_, index) => presignPart(key, uploadId, index + 1, PART_URL_SECONDS)),
  );
  return { uploadId, urls };
}

/** Joins the parts once all of them are in R2. */
export async function finishMultipart(folder: string, name: string, uploadId: string, parts: number) {
  const { supabase } = await requireOwner("/drop");
  const [key] = checkFolder(folder, [name]);
  checkUploadId(uploadId);
  if (await folderTaken(supabase, folder)) throw new Error("pasta já usada");
  await completeMultipart(key, uploadId, parts, MAX_FILE_BYTES);
}

/** Drops an unfinished multipart upload, so its parts stop taking space. */
export async function cancelMultipart(folder: string, name: string, uploadId: string) {
  await requireOwner("/drop");
  const [key] = checkFolder(folder, [name]);
  checkUploadId(uploadId);
  await abortMultipart(key, uploadId);
}

/** Removes the objects of an upload whose row was never saved. */
export async function discardUploads(folder: string, names: string[]) {
  const { supabase } = await requireOwner("/drop");
  const keys = checkFolder(folder, names);
  if (await folderTaken(supabase, folder)) return;
  await deleteObjects(keys);
}
