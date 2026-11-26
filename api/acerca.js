const { supabaseAdmin } = require("../conexion");
const express = require("express");
const requireAdmin = require("../middleware/requireAdmin");

const router = express.Router();

// Guarda el contenido de "Acerca de" (una sola fila, id = 1)
router.put("/", requireAdmin, async (req, res) => {
  try {
    const { titulo, resaltado, items } = req.body;

    if (!titulo || typeof titulo !== "string") {
      return res.status(400).json({ error: "El título es obligatorio" });
    }
    if (!Array.isArray(items)) {
      return res.status(400).json({ error: "items debe ser una lista" });
    }

    const itemsLimpios = items
      .map((it) => ({
        titulo: String(it?.titulo || "").trim(),
        texto: String(it?.texto || "").trim(),
      }))
      .filter((it) => it.titulo || it.texto);

    const { data, error } = await supabaseAdmin
      .from("acerca")
      .upsert({
        id: 1,
        titulo: titulo.trim(),
        resaltado: String(resaltado || "").trim(),
        items: itemsLimpios,
        updated_at: new Date().toISOString(),
      })
      .select()
      .single();

    if (error) throw error;
    res.json(data);
  } catch (err) {
    console.error("Error guardando acerca:", err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
