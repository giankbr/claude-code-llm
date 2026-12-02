/**
 * Images attached to a prompt (see CONTRACT.md, "Attachments"): checked here
 * for the web server (early 400) and again in the daemon (the authority).
 */
import type { PromptImage } from "../protocol.ts";

export const IMAGES_MAX = 6;
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
/**
 * All images of one message together. The ACP SDK refuses a single message
 * above 32 MiB and the agent process ends when it gets one; 20 MB of images
 * are about 27 MB as base64, which leaves room for the text.
 */
export const IMAGES_TOTAL_MAX_BYTES = 20 * 1024 * 1024;
export const IMAGE_MIMES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;

/** The longest base64 text that can still decode to `IMAGE_MAX_BYTES`. */
const DATA_MAX_CHARS = Math.ceil(IMAGE_MAX_BYTES / 3) * 4;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Images the user sent that cannot be used. The message names the problem. */
export class ImageInputError extends Error {}

/** Bytes that `data` decodes to, or -1 when it is not base64. Looks at the text only; nothing is decoded. */
export function base64Size(data: string): number {
  const pad = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  const body = data.length - pad;
  // Padded text comes in groups of four; unpadded text can only miss one or two chars of the last group.
  if (pad > 0 ? data.length % 4 !== 0 : body % 4 === 1) return -1;
  if (!BASE64.test(data)) return -1;
  return Math.floor((body * 3) / 4);
}

/** The image type the first bytes belong to, or undefined. */
function sniff(data: string): (typeof IMAGE_MIMES)[number] | undefined {
  const head = Buffer.from(data.slice(0, 24), "base64");
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
  const ascii = head.toString("latin1");
  if (ascii.startsWith("GIF87a") || ascii.startsWith("GIF89a")) return "image/gif";
  if (ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WEBP") return "image/webp";
  return undefined;
}

/**
 * `raw` as the images of one prompt: at most 6, each a supported type with
 * base64 data of at most 5 MB decoded whose first bytes are that type, and at
 * most 20 MB together. Absent means none. Throws `ImageInputError`; the data
 * strings are passed on as they are, never copied.
 */
export function checkPromptImages(raw: unknown): PromptImage[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new ImageInputError("The images must be a list.");
  if (raw.length > IMAGES_MAX) throw new ImageInputError(`At most ${IMAGES_MAX} images can be added to one message.`);
  let total = 0;
  const images = raw.map((entry, i): PromptImage => {
    const which = `Image ${i + 1}`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new ImageInputError(`${which} is not an image.`);
    const { mime, data } = entry as { mime?: unknown; data?: unknown };
    if (typeof mime !== "string" || !(IMAGE_MIMES as readonly string[]).includes(mime)) {
      const given = typeof mime === "string" && mime ? `"${mime.slice(0, 60)}"` : "a missing type";
      throw new ImageInputError(`${which} has ${given}. Only PNG, JPEG, GIF and WebP images can be attached.`);
    }
    if (typeof data !== "string" || data.length === 0) throw new ImageInputError(`${which} is empty.`);
    if (data.startsWith("data:")) throw new ImageInputError(`${which} must be plain base64, without the "data:" prefix.`);
    if (data.length > DATA_MAX_CHARS + 2) throw new ImageInputError(`${which} is too large (at most 5 MB).`);
    const size = base64Size(data);
    if (size < 0) throw new ImageInputError(`${which} is not valid base64.`);
    if (size === 0) throw new ImageInputError(`${which} is empty.`);
    if (size > IMAGE_MAX_BYTES) throw new ImageInputError(`${which} is too large (at most 5 MB).`);
    if (sniff(data) !== mime) throw new ImageInputError(`${which} is not a ${mime.slice("image/".length).toUpperCase()} file.`);
    total += size;
    return { mime, data };
  });
  if (total > IMAGES_TOTAL_MAX_BYTES) {
    throw new ImageInputError("The images are too large together (at most 20 MB in one message).");
  }
  return images;
}
