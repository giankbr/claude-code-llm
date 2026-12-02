import { describe, expect, test } from "bun:test";
import { base64Size, checkPromptImages, IMAGE_MAX_BYTES, IMAGES_TOTAL_MAX_BYTES, ImageInputError } from "./images.ts";
import { Thread } from "./thread.ts";

const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const sized = (head: Buffer, bytes: number) => Buffer.concat([head, Buffer.alloc(bytes - head.length)]).toString("base64");
const png = (bytes = 32) => sized(PNG_HEAD, bytes);
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46]).toString("base64");
const gif = Buffer.from("GIF89a\u0001\u0000\u0001\u0000", "latin1").toString("base64");
const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.from([4, 0, 0, 0]), Buffer.from("WEBPVP8 ")]).toString("base64");

const bad = (raw: unknown): string => {
  try {
    checkPromptImages(raw);
  } catch (err) {
    expect(err).toBeInstanceOf(ImageInputError);
    return (err as Error).message;
  }
  throw new Error("accepted");
};

describe("base64Size", () => {
  test("the decoded size, from the text alone", () => {
    for (let n = 0; n < 40; n++) {
      const text = Buffer.alloc(n, 7).toString("base64");
      expect(base64Size(text)).toBe(n);
      expect(base64Size(text.replace(/=+$/, ""))).toBe(n); // unpadded is fine too
    }
  });

  test("-1 for what is not base64", () => {
    for (const text of ["abc!", "a", "abcde", "ab=c", "a===", "=", "ab cd", "ab\ncd", "abc=", "YWJj\n", "ÿÿÿÿ", "ab-_"]) {
      expect([text, base64Size(text)]).toEqual([text, text === "abc=" ? 2 : -1]);
    }
  });
});

describe("checkPromptImages", () => {
  test("absent means none; good images pass through with the same data strings", () => {
    expect(checkPromptImages(undefined)).toEqual([]);
    expect(checkPromptImages(null)).toEqual([]);
    expect(checkPromptImages([])).toEqual([]);
    const data = png();
    const out = checkPromptImages([
      { mime: "image/png", data, extra: 1 },
      { mime: "image/jpeg", data: jpeg },
      { mime: "image/gif", data: gif },
      { mime: "image/webp", data: webp },
    ]);
    expect(out).toEqual([
      { mime: "image/png", data },
      { mime: "image/jpeg", data: jpeg },
      { mime: "image/gif", data: gif },
      { mime: "image/webp", data: webp },
    ]);
    expect(checkPromptImages(Array.from({ length: 6 }, () => ({ mime: "image/png", data })))).toHaveLength(6);
  });

  test("every problem is named", () => {
    const data = png();
    expect(bad("x")).toBe("The images must be a list.");
    expect(bad({ mime: "image/png", data })).toBe("The images must be a list.");
    expect(bad(Array.from({ length: 7 }, () => ({ mime: "image/png", data })))).toBe("At most 6 images can be added to one message.");
    expect(bad(["x"])).toBe("Image 1 is not an image.");
    expect(bad([{ mime: "image/png", data }, null])).toBe("Image 2 is not an image.");
    expect(bad([{ mime: "image/svg+xml", data }])).toBe('Image 1 has "image/svg+xml". Only PNG, JPEG, GIF and WebP images can be attached.');
    expect(bad([{ mime: "IMAGE/PNG", data }])).toContain('Image 1 has "IMAGE/PNG"');
    expect(bad([{ data }])).toBe("Image 1 has a missing type. Only PNG, JPEG, GIF and WebP images can be attached.");
    expect(bad([{ mime: "image/png" }])).toBe("Image 1 is empty.");
    expect(bad([{ mime: "image/png", data: "" }])).toBe("Image 1 is empty.");
    expect(bad([{ mime: "image/png", data: 5 }])).toBe("Image 1 is empty.");
    expect(bad([{ mime: "image/png", data: `data:image/png;base64,${data}` }])).toBe('Image 1 must be plain base64, without the "data:" prefix.');
    expect(bad([{ mime: "image/png", data: data.slice(0, 20) + "!" + data.slice(21) }])).toBe("Image 1 is not valid base64.");
    expect(bad([{ mime: "image/png", data: data + "\n" }])).toBe("Image 1 is not valid base64.");
    expect(bad([{ mime: "image/png", data }, { mime: "image/png", data: "a" }])).toBe("Image 2 is not valid base64.");
    // the bytes must be what the type says
    expect(bad([{ mime: "image/png", data: jpeg }])).toBe("Image 1 is not a PNG file.");
    expect(bad([{ mime: "image/jpeg", data }])).toBe("Image 1 is not a JPEG file.");
    expect(bad([{ mime: "image/webp", data: Buffer.from("<svg onload=alert(1)>").toString("base64") }])).toBe("Image 1 is not a WEBP file.");
  });

  test("5 MB decoded is the limit, to the byte", () => {
    const most = png(IMAGE_MAX_BYTES);
    expect(checkPromptImages([{ mime: "image/png", data: most }])[0]!.data).toBe(most);
    expect(bad([{ mime: "image/png", data: png(IMAGE_MAX_BYTES + 1) }])).toBe("Image 1 is too large (at most 5 MB).");
    expect(bad([{ mime: "image/png", data: png(IMAGE_MAX_BYTES + 3) }])).toBe("Image 1 is too large (at most 5 MB).");
    expect(bad([{ mime: "image/png", data: png(3 * IMAGE_MAX_BYTES) }])).toBe("Image 1 is too large (at most 5 MB).");
  });

  test("20 MB together is the limit of one message", () => {
    expect(IMAGES_TOTAL_MAX_BYTES).toBe(4 * IMAGE_MAX_BYTES);
    const full = { mime: "image/png", data: png(IMAGE_MAX_BYTES) };
    const small = { mime: "image/png", data: png(9) };
    expect(checkPromptImages([full, full, full, full])).toHaveLength(4);
    expect(bad([full, full, full, full, small])).toBe("The images are too large together (at most 20 MB in one message).");
    expect(bad([full, full, full, full, full, full])).toBe("The images are too large together (at most 20 MB in one message).");
  });
});

describe("images in a thread", () => {
  test("the user message counts them; a queued message keeps them in memory but not in what is saved", () => {
    const t = new Thread();
    expect(t.state().prompt).toEqual({ image: false });
    const rev = t.rev;
    t.setPromptImage(true);
    expect(t.rev).toBeGreaterThan(rev); // the page sees it through the normal poll
    expect(t.state().prompt).toEqual({ image: true });

    expect(t.userTurns()).toBe(0);
    t.startTurn("look", 2);
    expect(t.userTurns()).toBe(1);
    expect(t.items[0]).toMatchObject({ kind: "message", role: "user", text: "look", images: 2 });
    t.enqueue("next", ["a.txt"], [{ mime: "image/png", data: "SECRETDATA" }]);
    t.enqueue("plain");
    expect(t.state().queued).toEqual([
      { id: expect.any(String), text: "next", images: 1 },
      { id: expect.any(String), text: "plain" },
    ]);
    expect(t.queue[0]!.images).toEqual([{ mime: "image/png", data: "SECRETDATA" }]);

    const saved = JSON.stringify(t.serialise());
    expect(saved).not.toContain("SECRETDATA");
    const back = Thread.restore(JSON.parse(saved));
    expect(back.items[0]).toMatchObject({ kind: "message", role: "user", text: "look", images: 2 });
    expect(back.queue).toEqual([{ id: t.queue[0]!.id, text: "next", files: ["a.txt"] }, { id: t.queue[1]!.id, text: "plain" }]);
    expect(back.state().prompt).toEqual({ image: true });
    expect(back.userTurns()).toBe(1);

    t.endTurn("end_turn");
    t.startTurn("no pictures");
    expect("images" in t.items.at(-1)!).toBe(false);
    expect(Thread.restore({ items: [] }).state().prompt).toEqual({ image: false });
  });
});
