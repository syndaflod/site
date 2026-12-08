"use server";

import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { requireOwner } from "@/lib/supabase/server";
import { STORAGE_QUOTA_BYTES } from "@/lib/storage-limits";
import { copyObject, deleteObjects, moveObject, presignGet, presignPut } from "@/lib/r2";
import { fileKind, todaySaoPaulo, type FileKind } from "@/lib/format";
import { randomName, storageName } from "@/lib/file-names";
import { getTrack, parseTrackId } from "@/lib/spotify";

// Server Actions are public endpoints: every one checks the owner again.

export type StorageUsage = {
  quota: number;
  bytes: number;
  count: number;
  kinds: Record<FileKind, { count: number; bytes: number }>;
};

const PAGE = 1000; // PostgREST's default row cap per request

/**
 * Bytes stored in R2, by file type, for the storage panel on /view. Summed from
 * the files table (original uploads); the small thumb/preview copies aren't sized there.
 */
export async function getStorageUsage(): Promise<StorageUsage> {
  const { supabase } = await requireOwner("/view");
  const empty = () => ({ count: 0, bytes: 0 });
  const usage: StorageUsage = {
    quota: STORAGE_QUOTA_BYTES,
    bytes: 0,
    count: 0,
    kinds: { image: empty(), video: empty(), audio: empty(), pdf: empty(), text: empty(), other: empty() },
  };

  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from("files")
      .select("mime, size")
      .order("id")
      .range(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    for (const file of data ?? []) {
      const kind = usage.kinds[fileKind(file.mime)];
      kind.count += 1;
      kind.bytes += file.size;
      usage.count += 1;
      usage.bytes += file.size;
    }
    if (!data || data.length < PAGE) break;
  }
  return usage;
}

/** "data de hoje": the checkbox next to "pôr na gallery", or the /drop option sent with a song. */
const wantsToday = (formData?: FormData) => formData?.get("auto_date") === "on";

/**
 * Puts a row in /gallery or takes it out. Putting it in with "data de hoje" checked gives it
 * today's date, so it sorts with the newest; a date already set is kept.
 */
async function setGallery(table: GalleryTable, id: string, inGallery: boolean, formData?: FormData) {
  const { supabase } = await requireOwner(table === "tracks" ? `/view/musica/${id}` : `/view/${id}`);
  const { error } = await supabase.from(table).update({ in_gallery: inGallery }).eq("id", id);
  if (error) throw new Error(error.message);
  if (inGallery && wantsToday(formData)) {
    const { error: dateError } = await supabase
      .from(table)
      .update({ gallery_date: todaySaoPaulo() })
      .eq("id", id)
      .is("gallery_date", null);
    if (dateError) throw new Error(dateError.message);
  }
  refresh();
}

export async function setInGallery(id: string, inGallery: boolean, formData?: FormData) {
  if (inGallery) {
    await setGallery("files", id, true, formData);
    return;
  }

  // Taking a file out of /gallery: presigned links handed to visitors stay valid for hours, so
  // after hiding the row, move its objects to a fresh folder. Every old link then hits a key
  // that no longer exists. Only rows that were in the gallery are updated (and returned), so a
  // double submit moves the objects once.
  const { supabase } = await requireOwner(`/view/${id}`);
  const { data: hidden, error } = await supabase
    .from("files")
    .update({ in_gallery: false })
    .eq("id", id)
    .eq("in_gallery", true)
    .select("path, thumb_path, preview_path");
  if (error) throw new Error(error.message);
  refresh();
  if (hidden?.[0]) await moveToNewFolder(supabase, id, hidden[0]);
}

type StoredPaths = { path: string; thumb_path: string | null; preview_path: string | null };

/**
 * Moves a file's original and its _v/ copies from "<uuid>/…" to "<new uuid>/…": copy them,
 * point the row at the copies, then delete the old objects. The row never refers to a key
 * that's gone, so a failure at any step leaves the file working.
 */
async function moveToNewFolder(
  supabase: Awaited<ReturnType<typeof requireOwner>>["supabase"],
  id: string,
  file: StoredPaths,
) {
  const folder = crypto.randomUUID();
  const rehome = (key: string) => `${folder}/${key.slice(key.indexOf("/") + 1)}`;
  const keys = [file.path, file.thumb_path, file.preview_path].filter((key): key is string => Boolean(key));
  const copies = keys.map(rehome);

  const fail = async (reason: string): Promise<never> => {
    // The row still points at the old keys, so the copies are the only thing to clean up.
    const cleaned = await deleteObjects(copies).then(() => true, () => false);
    throw new Error(
      `saiu da gallery, mas os links antigos não foram invalidados: ${reason}`
        + (cleaned ? "" : ` (sobraram cópias em ${folder}/)`),
    );
  };
  const message = (reason: unknown) => (reason instanceof Error ? reason.message : String(reason));

  try {
    await Promise.all(keys.map((key, index) => copyObject(key, copies[index])));
  } catch (reason) {
    await fail(message(reason));
  }

  const { error } = await supabase
    .from("files")
    .update({
      path: rehome(file.path),
      thumb_path: file.thumb_path && rehome(file.thumb_path),
      preview_path: file.preview_path && rehome(file.preview_path),
    })
    .eq("id", id);
  if (error) await fail(error.message);
  refresh();

  try {
    await deleteObjects(keys);
  } catch (reason) {
    throw new Error(`saiu da gallery, mas os links antigos ainda funcionam: ${message(reason)}`);
  }
}

/**
 * Gives an uploaded file a random name, like the "nome aleatório" upload option: the row's
 * name and the stored object's key both change, so the original name is gone from links too.
 */
export async function randomizeName(id: string) {
  const { supabase } = await requireOwner(`/view/${id}`);
  const { data: file, error: readError } = await supabase.from("files").select("path, name").eq("id", id).single();
  if (readError || !file) throw new Error(readError?.message ?? "arquivo não encontrado");

  const name = randomName(file.name);
  const folder = file.path.slice(0, file.path.lastIndexOf("/") + 1);
  const path = `${folder}${storageName(name)}`;

  await moveObject(file.path, path);

  const { error } = await supabase.from("files").update({ name, path }).eq("id", id);
  if (error) {
    // Put the object back so the row still points at it.
    const undoError = await moveObject(path, file.path).then(
      () => null,
      (undo: unknown) => (undo instanceof Error ? undo : new Error(String(undo))),
    );
    throw new Error(
      undoError ? `${error.message} (e o arquivo ficou em ${path}: ${undoError.message})` : error.message,
    );
  }
  refresh();
}

// ---------------------------------------------------------------------------
// Share links: /s/<token> makes one file public for a while, without /gallery
// ---------------------------------------------------------------------------

/** How long a share link lasts, by the value of the duration select on /view/[id]. */
const SHARE_DURATIONS = {
  "2h": 2 * 60 * 60 * 1000,
  "1d": 24 * 60 * 60 * 1000,
  "1w": 7 * 24 * 60 * 60 * 1000,
  "1m": 30 * 24 * 60 * 60 * 1000,
  forever: null,
} as const;

export type ShareDuration = keyof typeof SHARE_DURATIONS;
export type CreateShareState = { status: "idle" | "created" | "error"; token?: string; message?: string };

export async function createShare(
  id: string,
  _previous: CreateShareState,
  formData: FormData,
): Promise<CreateShareState> {
  const { supabase } = await requireOwner(`/view/${id}`);
  // The duration comes from the browser, so it's looked up, not trusted.
  const duration = String(formData.get("duration") ?? "");
  if (!Object.hasOwn(SHARE_DURATIONS, duration)) return { status: "error", message: "duração inválida." };
  const ms = SHARE_DURATIONS[duration as ShareDuration];

  // 16 random bytes → 22 URL-safe characters, the shape the shares table checks.
  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url");
  const { error } = await supabase.from("shares").insert({
    file_id: id,
    token,
    expires_at: ms === null ? null : new Date(Date.now() + ms).toISOString(),
  });
  if (error) return { status: "error", message: error.message };
  refresh();
  return { status: "created", token };
}

export async function revokeShare(fileId: string, shareId: string) {
  const { supabase } = await requireOwner(`/view/${fileId}`);
  const { error } = await supabase.from("shares").delete().eq("id", shareId).eq("file_id", fileId);
  if (error) throw new Error(error.message);
  refresh();
}

const MAX_COMMENT = 1000;

/** "13/11/2026" → "2026-11-13", or null when it isn't a real calendar day (31/02, 13/13). */
function parseDay(value: string) {
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value);
  if (!match) return null;
  const [, day, month, year] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  const iso = `${year}-${month}-${day}`;
  return date.toISOString().slice(0, 10) === iso ? iso : null;
}

export type GalleryDetailsState = { status: "idle" | "saved" | "error"; message?: string };

/** Rows with a gallery date and comment: uploaded photos and videos, and Spotify songs. */
export type GalleryTable = "files" | "tracks";

export async function saveGalleryDetails(
  target: GalleryTable,
  id: string,
  _previous: GalleryDetailsState,
  formData: FormData,
): Promise<GalleryDetailsState> {
  // Bound arguments come from the browser, so the table name is checked, not trusted.
  const table: GalleryTable = target === "tracks" ? "tracks" : "files";
  const { supabase } = await requireOwner(table === "tracks" ? `/view/musica/${id}` : `/view/${id}`);

  const date = String(formData.get("gallery_date") ?? "").trim();
  const comment = String(formData.get("gallery_comment") ?? "").trim();
  const day = date ? parseDay(date) : null;
  if (date && !day) {
    return { status: "error", message: "essa data não existe. use dd/mm/aaaa." };
  }
  if (comment.length > MAX_COMMENT) {
    return { status: "error", message: `comentário passa de ${MAX_COMMENT} caracteres.` };
  }

  const { error } = await supabase
    .from(table)
    .update({ gallery_date: day, gallery_comment: comment || null })
    .eq("id", id);
  if (error) return { status: "error", message: error.message };
  refresh();
  return { status: "saved" };
}

export async function deleteFile(id: string) {
  const { supabase } = await requireOwner(`/view/${id}`);
  const { data: file } = await supabase.from("files").select("path, thumb_path, preview_path").eq("id", id).single();
  if (file) {
    // Row first: if it fails nothing changed; if storage then fails, only unlisted objects remain.
    const { error } = await supabase.from("files").delete().eq("id", id);
    if (error) throw new Error(error.message);
    await deleteObjects(
      [file.path, file.thumb_path, file.preview_path].filter((path): path is string => Boolean(path)),
    );
  }
  redirect("/view");
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------
// Video covers picked on the file's page: the browser grabs the frame, encodes the stills and
// PUTs them to R2; these sign the upload and then point the row at the new stills.
// ---------------------------------------------------------------------------

type CoverExt = "webp" | "jpg";
const COVER_KEY = /^_v\/(thumb|preview)-[a-z0-9]{1,16}\.(webp|jpg)$/;

async function videoFolder(id: string) {
  if (!UUID.test(id)) throw new Error("arquivo inválido");
  const { supabase } = await requireOwner(`/view/${id}`);
  const { data: file, error } = await supabase
    .from("files")
    .select("path, mime, thumb_path, preview_path")
    .eq("id", id)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!file || fileKind(file.mime) !== "video") throw new Error("vídeo não encontrado");
  return { supabase, file, folder: file.path.split("/")[0] };
}

/** A fresh GET URL for the video itself: one the player already loaded may be cached without CORS headers. */
export async function signCoverSource(id: string) {
  const { file } = await videoFolder(id);
  return presignGet(file.path, 10 * 60);
}

/**
 * PUT URLs for a new thumb and preview. New names each time: the old stills are cached by
 * browsers for a year under their own keys, so writing over them would keep showing the old frame.
 */
export async function signCover(id: string, thumbExt: CoverExt | null, previewExt: CoverExt | null) {
  const { folder } = await videoFolder(id);
  const stamp = Date.now().toString(36);
  const sign = async (name: "thumb" | "preview", ext: CoverExt | null) => {
    if (ext !== "webp" && ext !== "jpg") return null;
    const key = `${folder}/_v/${name}-${stamp}.${ext}`;
    return { key, url: await presignPut(key) };
  };
  return { thumb: await sign("thumb", thumbExt), preview: await sign("preview", previewExt) };
}

/** Points the row at the stills just uploaded, then removes the ones they replace. */
export async function saveCover(
  id: string,
  thumbKey: string | null,
  previewKey: string | null,
  width: number,
  height: number,
) {
  const { supabase, file, folder } = await videoFolder(id);
  const check = (key: string | null) => {
    if (key === null) return null;
    if (!key.startsWith(`${folder}/`) || !COVER_KEY.test(key.slice(folder.length + 1))) throw new Error("capa inválida");
    return key;
  };
  const thumb = check(thumbKey);
  const preview = check(previewKey);
  if (!thumb && !preview) throw new Error("capa vazia");
  const size = (value: number) => (Number.isSafeInteger(value) && value > 0 && value < 100_000 ? value : null);

  const { error } = await supabase
    .from("files")
    .update({ thumb_path: thumb, preview_path: preview, width: size(width), height: size(height) })
    .eq("id", id);
  if (error) throw new Error(error.message);
  const old = [file.thumb_path, file.preview_path].filter(
    (path): path is string => Boolean(path) && path !== thumb && path !== preview,
  );
  await deleteObjects(old).catch((cause) => console.error(`saveCover: old stills kept: ${cause}`));
  refresh();
}

/** Deletes the uploads and songs picked on the /view grid. Returns how many rows went. */
export async function deleteItems(items: { kind: "file" | "track"; id: string }[]) {
  const { supabase } = await requireOwner("/view");
  const ids = (kind: "file" | "track") =>
    [...new Set(items.filter((item) => item.kind === kind && UUID.test(item.id)).map((item) => item.id))];
  const fileIds = ids("file");
  const trackIds = ids("track");

  let deleted = 0;
  if (fileIds.length) {
    // Same order as deleteFile: rows first, then the objects they pointed to.
    const { data: files, error } = await supabase
      .from("files")
      .delete()
      .in("id", fileIds)
      .select("path, thumb_path, preview_path");
    if (error) throw new Error(error.message);
    deleted += files.length;
    await deleteObjects(
      files.flatMap((file) => [file.path, file.thumb_path, file.preview_path]).filter((path): path is string => Boolean(path)),
    );
  }
  if (trackIds.length) {
    const { data: tracks, error } = await supabase.from("tracks").delete().in("id", trackIds).select("id");
    if (error) throw new Error(error.message);
    deleted += tracks.length;
  }
  refresh();
  return deleted;
}

// ---------------------------------------------------------------------------
// Spotify songs: their own rows in the tracks table, shown in /gallery next to the photos
// ---------------------------------------------------------------------------

export type AddTrackState = { status: "idle" | "added" | "error"; message?: string; id?: string };

/** Adds the song behind a pasted Spotify link, straight into /gallery. */
export async function addTrack(_previous: AddTrackState, formData: FormData): Promise<AddTrackState> {
  const { supabase } = await requireOwner("/drop");
  const link = String(formData.get("spotify_link") ?? "").trim();
  if (!link) return { status: "error", message: "cole um link de música do spotify." };
  const trackId = parseTrackId(link);
  if (!trackId) return { status: "error", message: "isso não é um link de música do spotify." };

  const { data: existing } = await supabase.from("tracks").select("name").eq("spotify_id", trackId).limit(1);
  if (existing?.length) return { status: "error", message: `essa música já está aqui: ${existing[0].name}.` };

  let track;
  try {
    track = await getTrack(trackId);
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "erro ao buscar a música." };
  }

  const { data: added, error } = await supabase.from("tracks").insert({
    spotify_id: track.id,
    name: track.name,
    artists: track.artists,
    album: track.album,
    year: track.year,
    cover: track.cover,
    duration_ms: track.duration_ms,
    in_gallery: true,
    gallery_date: wantsToday(formData) ? todaySaoPaulo() : null,
  }).select("id").single();
  // 23505: the unique index caught a song added at the same moment from somewhere else.
  if (error?.code === "23505") return { status: "error", message: "essa música já está aqui." };
  if (error) return { status: "error", message: error.message };
  refresh();
  return { status: "added", message: `adicionada: ${track.name} — ${track.artists.join(", ")}`, id: added.id };
}

export async function setTrackInGallery(id: string, inGallery: boolean, formData?: FormData) {
  await setGallery("tracks", id, inGallery, formData);
}

export async function deleteTrack(id: string) {
  const { supabase } = await requireOwner(`/view/musica/${id}`);
  const { error } = await supabase.from("tracks").delete().eq("id", id);
  if (error) throw new Error(error.message);
  redirect("/view");
}
