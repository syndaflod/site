import { fileKind, type FileFilter } from "@/lib/format";

type Dated = { id: string; created_at: string };

export type MediaItem<F extends Dated & { mime: string }, T extends Dated> =
  | { kind: "file"; file: F; id: string; created_at: string }
  | { kind: "track"; track: T; id: string; created_at: string };

/** The /view grid's rules: uploads and songs that match the filter, in one list, newest first. */
export function mediaList<F extends Dated & { mime: string }, T extends Dated>(
  files: F[],
  tracks: T[],
  filter: FileFilter,
): MediaItem<F, T>[] {
  const shownFiles = filter === "music" ? [] : files.filter((file) => filter === "all" || fileKind(file.mime) === filter);
  const shownTracks = filter === "all" || filter === "music" ? tracks : [];
  return [
    ...shownFiles.map((file) => ({ kind: "file" as const, file, id: file.id, created_at: file.created_at })),
    ...shownTracks.map((track) => ({ kind: "track" as const, track, id: track.id, created_at: track.created_at })),
  ].sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
}

/** "?tipo=img" for a filter, nothing for "all". */
export const filterQuery = (filter: FileFilter) => (filter === "all" ? "" : `?tipo=${filter}`);

export function mediaHref(item: { kind: "file" | "track"; id: string }, filter: FileFilter) {
  return `${item.kind === "track" ? "/view/musica" : "/view"}/${item.id}${filterQuery(filter)}`;
}

type Client = Awaited<ReturnType<typeof import("@/lib/supabase/server").createClient>>;

/**
 * The items before and after this one in the /view grid under the same filter. An item the
 * filter leaves out (a link opened with another ?tipo=) steps through the whole list instead.
 */
export async function mediaNeighbors(supabase: Client, current: { kind: "file" | "track"; id: string }, filter: FileFilter) {
  const [{ data: files }, { data: tracks }] = await Promise.all([
    supabase.from("files").select("id, mime, created_at"),
    supabase.from("tracks").select("id, created_at"),
  ]);
  const find = (list: { kind: string; id: string }[]) =>
    list.findIndex((item) => item.kind === current.kind && item.id === current.id);

  let scope = filter;
  let list = mediaList(files ?? [], tracks ?? [], scope);
  let index = find(list);
  if (index === -1 && scope !== "all") {
    scope = "all";
    list = mediaList(files ?? [], tracks ?? [], scope);
    index = find(list);
  }
  if (index === -1) return { prev: null, next: null };

  const at = (i: number) => (list[i] ? mediaHref(list[i], scope) : null);
  return { prev: at(index - 1), next: at(index + 1) };
}
