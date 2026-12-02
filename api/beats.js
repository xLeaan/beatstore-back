const { supabasePublic, supabaseAdmin } = require("../conexion");
const express = require("express");
const multer = require("multer");
const path = require("path");
const requireAdmin = require("../middleware/requireAdmin");
const {
  BUCKET_PUBLICO,
  BUCKET_PRIVADO,
  archivoDelBucket,
  urlPublica,
  subirAudioBeat,
} = require("../lib/almacenamiento");

const router = express.Router();
const storage =  multer.memoryStorage();
const upload = multer({ storage });

router.post("/", requireAdmin, upload.fields([{ name: "audio" }, { name: "imagen_beat" }]), async (req, res) => {
    try {
        const { nombre_beat, precio, disponible_beat } = req.body;
        const file = req.files["audio"]?.[0];
        const imagen_beat = req.files["imagen_beat"]?.[0];

        if (!file) return res.status(400).json({ error: "No se ha subido ningún archivo" });
        if (!imagen_beat) return res.status(400).json({ error: "Falta la imagen del beat" });

        // Audio completo → bucket privado; vista previa de 45 s → bucket público
        let audio;
        try {
            audio = await subirAudioBeat(file.buffer, file.originalname, file.mimetype);
        } catch (err) {
            console.error("Error procesando el audio:", err);
            return res.status(400).json({ error: "No se pudo procesar el audio. Revisa que sea un archivo de audio válido." });
        }

        const imagenName = `${Date.now()}-${imagen_beat.originalname}`;
        // Subir imagen al bucket
        const { error: uploadImageError } = await supabaseAdmin.storage
            .from(BUCKET_PUBLICO)
            .upload(imagenName, imagen_beat.buffer, {
                contentType: imagen_beat.mimetype,
            })

        if (uploadImageError) throw uploadImageError;

        const beatUrl = audio.url_beat;
        const imagenUrl = urlPublica(imagenName);

        // Guardar metadatos en la tabla
        const { error: insertError } = await supabaseAdmin
            .from("beats")
            .insert([{ nombre_beat: nombre_beat, url_beat: beatUrl, archivo_beat: audio.archivo_beat, precio, disponible_beat, imagen_beat: imagenUrl }]);

        if (insertError) throw insertError;


        res.json({ message: "Beat subido correctamente", url: beatUrl, nombre_beat, precio, disponible_beat });
    } catch (error) {
        console.error("Error subiendo el beat:", error);
        res.status(500).json({ error: error.message });
    }
})

router.get("/getBeats", async (req, res) => {
  try {
    const { data, error } = await supabasePublic
      .from("beats")
      .select("id_beat, nombre_beat, url_beat, precio, disponible_beat, created_at, imagen_beat")
      .order("created_at", { ascending: false });

    if (error) throw error;

    res.json(data);
  } catch (err) {
    console.error("Error obteniendo beats:", err);
    res.status(500).json({ error: err.message });
  }
});

// Editar beat: nombre, precio, disponibilidad y/o imagen (todos opcionales).
// Acepta JSON o multipart (cuando viene una imagen nueva en "imagen_beat").
router.patch("/:id", requireAdmin, upload.single("imagen_beat"), async (req, res) => {
  try {
    const { nombre_beat, precio, disponible_beat } = req.body;
    const cambios = {};

    if (nombre_beat !== undefined) {
      if (!String(nombre_beat).trim()) return res.status(400).json({ error: "El nombre no puede estar vacío" });
      cambios.nombre_beat = String(nombre_beat).trim();
    }
    if (precio !== undefined) {
      const n = Number(precio);
      if (!Number.isFinite(n) || n < 0) return res.status(400).json({ error: "El precio debe ser un número válido" });
      cambios.precio = n;
    }
    if (disponible_beat !== undefined) {
      // En multipart llega como texto
      const valor = disponible_beat === true || disponible_beat === "true"
        ? true
        : disponible_beat === false || disponible_beat === "false" ? false : null;
      if (valor === null) return res.status(400).json({ error: "disponible_beat debe ser true o false" });
      cambios.disponible_beat = valor;
    }

    // Imagen nueva: se sube primero y la anterior se borra al final
    let imagenAnterior = null;
    if (req.file) {
      if (!req.file.mimetype.startsWith("image/")) {
        return res.status(400).json({ error: "El archivo debe ser una imagen" });
      }
      const { data: actual, error: actualError } = await supabaseAdmin
        .from("beats").select("imagen_beat").eq("id_beat", req.params.id);
      if (actualError) throw actualError;
      if (!actual.length) return res.status(404).json({ error: "El beat no existe o ya fue eliminado" });
      imagenAnterior = archivoDelBucket(actual[0].imagen_beat);

      const imagenName = `${Date.now()}-${req.file.originalname}`;
      const { error: uploadError } = await supabaseAdmin.storage
        .from("beats")
        .upload(imagenName, req.file.buffer, { contentType: req.file.mimetype });
      if (uploadError) throw uploadError;

      cambios.imagen_beat = supabaseAdmin.storage.from("beats").getPublicUrl(imagenName).data.publicUrl;
    }

    if (!Object.keys(cambios).length) return res.status(400).json({ error: "No hay cambios para guardar" });

    const { data, error } = await supabaseAdmin
      .from("beats")
      .update(cambios)
      .eq("id_beat", req.params.id)
      .select();

    if (error) throw error;
    if (!data.length) return res.status(404).json({ error: "El beat no existe o ya fue eliminado" });

    if (imagenAnterior) {
      const { error: removeError } = await supabaseAdmin.storage.from("beats").remove([imagenAnterior]);
      if (removeError) console.error("No se pudo borrar la imagen anterior:", removeError);
    }

    res.json(data[0]);
  } catch (err) {
    console.error("Error actualizando beat:", err);
    res.status(500).json({ error: err.message });
  }
});

// Eliminar beat (fila + archivos de audio e imagen)
router.delete("/:id", requireAdmin, async (req, res) => {
  try {
    const { data: borrados, error } = await supabaseAdmin
      .from("beats")
      .delete()
      .eq("id_beat", req.params.id)
      .select("url_beat, archivo_beat, imagen_beat");

    if (error) throw error;
    if (!borrados.length) return res.status(404).json({ error: "El beat no existe o ya fue eliminado" });

    // El beat ya se borró; si fallan los archivos solo lo registramos
    const beat = borrados[0];
    const archivos = [archivoDelBucket(beat.url_beat), archivoDelBucket(beat.imagen_beat)].filter(Boolean);
    if (archivos.length) {
      const { error: storageError } = await supabaseAdmin.storage.from(BUCKET_PUBLICO).remove(archivos);
      if (storageError) console.error("No se pudieron borrar los archivos:", storageError);
    }
    if (beat.archivo_beat) {
      const { error: storageError } = await supabaseAdmin.storage.from(BUCKET_PRIVADO).remove([beat.archivo_beat]);
      if (storageError) console.error("No se pudo borrar el audio original:", storageError);
    }

    res.json({ message: "Beat eliminado" });
  } catch (err) {
    console.error("Error eliminando beat:", err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
