const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const ffmpeg = require("ffmpeg-static");
const { supabaseAdmin } = require("../conexion");

// Bucket público: imágenes y vistas previas (lo que se escucha en la tienda)
const BUCKET_PUBLICO = "beats";
// Bucket privado: el audio completo. Solo se descarga con un enlace firmado tras pagar.
const BUCKET_PRIVADO = "beats-originales";

// Vista previa: primeros 45 s con desvanecimiento al final
const PREVIEW_SEG = 45;
const FADE_SEG = 4;

// Saca la ruta del archivo dentro del bucket público a partir de su URL pública
const archivoDelBucket = (url) => {
  const marca = `/object/public/${BUCKET_PUBLICO}/`;
  const i = (url || "").indexOf(marca);
  return i === -1 ? null : decodeURIComponent(url.slice(i + marca.length).split("?")[0]);
};

const urlPublica = (ruta) => supabaseAdmin.storage.from(BUCKET_PUBLICO).getPublicUrl(ruta).data.publicUrl;

// Nombre seguro para Storage (sin espacios ni caracteres raros)
const nombreArchivo = (original) => {
  const ext = path.extname(original || "").toLowerCase();
  const base = path
    .basename(original || "audio", ext)
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .slice(0, 60);
  return `${Date.now()}-${base || "audio"}${ext}`;
};

// Genera la vista previa en MP3 a partir del audio completo
async function generarPreview(buffer, nombreOriginal) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "beat-"));
  const entrada = path.join(dir, `entrada${path.extname(nombreOriginal || "") || ".audio"}`);
  const salida = path.join(dir, "preview.mp3");
  try {
    await fs.writeFile(entrada, buffer);
    await new Promise((resolve, reject) => {
      execFile(
        ffmpeg,
        [
          "-hide_banner", "-loglevel", "error", "-y",
          "-i", entrada,
          "-t", String(PREVIEW_SEG),
          "-af", `afade=t=out:st=${PREVIEW_SEG - FADE_SEG}:d=${FADE_SEG}`,
          "-vn", "-codec:a", "libmp3lame", "-b:a", "128k",
          salida,
        ],
        (err, _stdout, stderr) => (err ? reject(new Error(`ffmpeg: ${stderr || err.message}`)) : resolve())
      );
    });
    return await fs.readFile(salida);
  } finally {
    fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// Sube el audio completo al bucket privado y su vista previa al público.
// Devuelve { archivo_beat, url_beat } para guardar en la tabla beats.
async function subirAudioBeat(buffer, nombreOriginal, contentType) {
  const preview = await generarPreview(buffer, nombreOriginal);

  const rutaOriginal = nombreArchivo(nombreOriginal);
  const { error: originalError } = await supabaseAdmin.storage
    .from(BUCKET_PRIVADO)
    .upload(rutaOriginal, buffer, { contentType });
  if (originalError) throw originalError;

  const rutaPreview = `previews/${path.parse(rutaOriginal).name}-${crypto.randomBytes(3).toString("hex")}.mp3`;
  const { error: previewError } = await supabaseAdmin.storage
    .from(BUCKET_PUBLICO)
    .upload(rutaPreview, preview, { contentType: "audio/mpeg" });
  if (previewError) {
    await supabaseAdmin.storage.from(BUCKET_PRIVADO).remove([rutaOriginal]);
    throw previewError;
  }

  return { archivo_beat: rutaOriginal, url_beat: urlPublica(rutaPreview) };
}

// Enlace temporal para descargar el audio completo de un beat comprado
async function enlaceDescarga(beat, nombreDescarga, segundos) {
  // Beats aún no migrados: el audio completo sigue en el bucket público
  const [bucket, ruta] = beat.archivo_beat
    ? [BUCKET_PRIVADO, beat.archivo_beat]
    : [BUCKET_PUBLICO, archivoDelBucket(beat.url_beat)];
  if (!ruta) return null;

  const extension = path.extname(ruta);
  const { data, error } = await supabaseAdmin.storage
    .from(bucket)
    .createSignedUrl(ruta, segundos, { download: `${nombreDescarga}${extension}` });
  if (error) {
    console.error("Error firmando descarga:", error);
    return null;
  }
  return data.signedUrl;
}

module.exports = {
  BUCKET_PUBLICO,
  BUCKET_PRIVADO,
  archivoDelBucket,
  urlPublica,
  generarPreview,
  subirAudioBeat,
  enlaceDescarga,
};
