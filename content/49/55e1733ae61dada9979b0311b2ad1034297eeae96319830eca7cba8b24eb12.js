// Unpacks the KTX2 files of a compressed set of textures, apart from the page, so that no frame of the game waits
// for one. A build puts this file in a game's content only where the game has a compressed set, with the two
// files of the transcoder beside it, and a page starts it only on a device that plays with such a set.
//
// Every message has an `id` of its own, which its answer carries. The page first sends `open`: the addresses of the
// transcoder's script and of its WebAssembly. It then sends a texture's `file`, is answered with what the file
// holds, and sends the `target` it is to be unpacked to, with the id the file was sent under as `of`. A message
// with `of` and no target lets the file go. An answer has `failure` where there is nothing else to answer with. A
// failure to open says `unusable` where the transcoder's files came and this device could not run them.
let basis;

/** The transcoder's name for each target, for a texture with alpha and for one without. */
const formats = {
  astc: ["cTFASTC_4x4_RGBA", "cTFASTC_4x4_RGBA"],
  bc7: ["cTFBC7_RGBA", "cTFBC7_RGBA"],
  etc2: ["cTFETC2_RGBA", "cTFETC1_RGB"],
  s3tc: ["cTFBC3_RGBA", "cTFBC1_RGB"],
  pvrtc: ["cTFPVRTC1_4_RGBA", "cTFPVRTC1_4_RGB"],
  rgba: ["cTFRGBA32", "cTFRGBA32"],
};

/** The bytes every KTX2 file begins with. */
const identifier = [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a];

// The files that have been read and wait to be told their target, by id.
const opened = new Map();

function close(id) {
  const file = opened.get(id);
  if (!file) return;
  opened.delete(id);
  file.close();
  file.delete();
}

/** Reads a file, and answers what it holds: the form of its texture, its size, its alpha and its levels. */
function read(id, bytes) {
  const given = new Uint8Array(bytes);
  if (given.length < identifier.length || identifier.some((byte, at) => given[at] !== byte))
    throw new Error("It is not a KTX2 file.");
  const file = new basis.KTX2File(given);
  opened.set(id, file);
  if (!file.isValid()) throw new Error("It is not a KTX2 file the transcoder reads.");
  const kind = file.isETC1S() ? "etc1s" : file.isUASTC_LDR_4x4() ? "uastc" : undefined;
  if (!kind || file.getFaces() !== 1 || file.getLayers() > 1)
    throw new Error("It holds something other than one picture as ETC1S or UASTC.");
  return {
    kind,
    width: file.getWidth(),
    height: file.getHeight(),
    alpha: Boolean(file.getHasAlpha()),
    levels: file.getLevels(),
  };
}

/** Unpacks every level of a file that was read to a target, the largest first. */
function unpack(id, target, alpha) {
  const file = opened.get(id);
  if (!file) throw new Error("The file was not read.");
  const name = formats[target]?.[alpha ? 0 : 1];
  const format = name === undefined ? undefined : basis.transcoder_texture_format[name]?.value;
  if (format === undefined) throw new Error(`The transcoder has no target ${target}.`);
  if (!file.startTranscoding()) throw new Error("The transcoder could not begin.");
  const levels = [];
  for (let level = 0, count = file.getLevels(); level < count; level++) {
    const { origWidth: width, origHeight: height } = file.getImageLevelInfo(level, 0, 0);
    const data = new Uint8Array(file.getImageTranscodedSizeInBytes(level, 0, 0, format));
    if (!data.length || !file.transcodeImage(data, level, 0, 0, format, 0, -1, -1))
      throw new Error(`Level ${level} could not be unpacked to ${target}.`);
    levels.push({ width, height, data });
  }
  return levels;
}

self.onmessage = async ({ data }) => {
  const { id } = data;
  let fetched = false;
  try {
    if (data.open) {
      importScripts(data.open.script);
      const answer = await fetch(data.open.wasm);
      if (!answer.ok) throw new Error(`The transcoder answered ${answer.status}.`);
      // The bytes are given as they are, so that it does not matter what a host says a .wasm file is.
      const bytes = await answer.arrayBuffer();
      fetched = true;
      let refuse;
      const refused = new Promise((_, reject) => (refuse = reject));
      basis = await Promise.race([
        self.BASIS({
          instantiateWasm(imports, done) {
            WebAssembly.instantiate(bytes, imports).then(({ instance }) => done(instance), refuse);
            return {};
          },
        }),
        refused,
      ]);
      basis.initializeBasis();
      self.postMessage({ id, ready: true });
    } else if (data.file) {
      if (!basis) throw new Error("The transcoder is not open.");
      self.postMessage({ id, holds: read(id, data.file) });
    } else if (data.target) {
      try {
        const levels = unpack(data.of, data.target, data.alpha);
        self.postMessage(
          { id, levels },
          levels.map(({ data: bytes }) => bytes.buffer),
        );
      } finally {
        close(data.of);
      }
    } else close(data.of);
  } catch (error) {
    close(id);
    self.postMessage({
      id,
      failure: error instanceof Error ? error.message : String(error),
      ...(fetched && !basis && { unusable: true }),
    });
  }
};
