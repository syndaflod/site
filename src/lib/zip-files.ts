import { zip, type AsyncZippable } from "fflate";

// Already compressed: deflating them again costs time and saves next to nothing.
const STORED = /^(image\/(jpeg|png|webp|gif|avif|heic|heif)|video\/|audio\/|application\/(zip|x-7z-compressed|x-rar-compressed|gzip))/;

/** Entry names must be unique inside the zip: "a.jpg", "a (2).jpg"… */
function uniqueName(name: string, taken: Set<string>) {
  let candidate = name;
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let n = 2; taken.has(candidate); n += 1) candidate = `${base} (${n})${ext}`;
  taken.add(candidate);
  return candidate;
}

/** One zip of the given files, built in the browser (fflate deflates off the main thread). */
export async function zipFiles(files: File[], name: string): Promise<File> {
  const taken = new Set<string>();
  const entries: AsyncZippable = {};
  for (const file of files) {
    const data = new Uint8Array(await file.arrayBuffer());
    entries[uniqueName(file.name.replace(/[\\/]/g, "_"), taken)] = [
      data,
      { level: STORED.test(file.type) ? 0 : 6, mtime: file.lastModified || Date.now() },
    ];
  }
  const bytes = await new Promise<Uint8Array>((resolve, reject) =>
    zip(entries, (error, result) => (error ? reject(error) : resolve(result))),
  );
  return new File([bytes as BlobPart], name, { type: "application/zip" });
}
