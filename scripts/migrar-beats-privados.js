// Migra los beats existentes al esquema seguro:
//   - el audio completo se copia al bucket privado (beats.archivo_beat)
//   - se genera una vista previa de 45 s en el bucket público (beats.url_beat)
//   - se borra el audio completo del bucket público
//
// Uso (desde la carpeta backend):  npm run migrar-beats
// Se puede correr varias veces: solo procesa beats sin archivo_beat.

const { supabaseAdmin } = require("../conexion");
const {
  BUCKET_PUBLICO,
  BUCKET_PRIVADO,
  archivoDelBucket,
  subirAudioBeat,
} = require("../lib/almacenamiento");

async function main() {
  const { data: beats, error } = await supabaseAdmin
    .from("beats")
    .select("id_beat, nombre_beat, url_beat, archivo_beat")
    .is("archivo_beat", null);
  if (error) throw error;

  // Comprobar que el bucket privado existe y es privado
  const { data: bucket, error: bucketError } = await supabaseAdmin.storage.getBucket(BUCKET_PRIVADO);
  if (bucketError || !bucket) throw new Error(`No existe el bucket "${BUCKET_PRIVADO}" en Supabase`);
  if (bucket.public) throw new Error(`El bucket "${BUCKET_PRIVADO}" es público: márcalo como privado`);

  console.log(`Beats por migrar: ${beats.length}`);
  let ok = 0;

  for (const beat of beats) {
    const etiqueta = `[${beat.id_beat}] ${beat.nombre_beat}`;
    try {
      const rutaVieja = archivoDelBucket(beat.url_beat);
      if (!rutaVieja) throw new Error(`url_beat no apunta al bucket "${BUCKET_PUBLICO}"`);

      const { data: blob, error: downloadError } = await supabaseAdmin.storage.from(BUCKET_PUBLICO).download(rutaVieja);
      if (downloadError) throw downloadError;
      const buffer = Buffer.from(await blob.arrayBuffer());

      const audio = await subirAudioBeat(buffer, rutaVieja, blob.type || "audio/mpeg");

      const { error: updateError } = await supabaseAdmin
        .from("beats")
        .update({ url_beat: audio.url_beat, archivo_beat: audio.archivo_beat })
        .eq("id_beat", beat.id_beat);
      if (updateError) throw updateError;

      // Solo cuando la fila ya apunta a los archivos nuevos se borra el audio público
      const { error: removeError } = await supabaseAdmin.storage.from(BUCKET_PUBLICO).remove([rutaVieja]);
      if (removeError) console.warn(`${etiqueta}: migrado, pero no se pudo borrar ${rutaVieja}:`, removeError.message);

      ok++;
      console.log(`✓ ${etiqueta}`);
    } catch (err) {
      console.error(`✗ ${etiqueta}: ${err.message}`);
    }
  }

  console.log(`Listo: ${ok}/${beats.length} beats migrados.`);
  if (ok < beats.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
