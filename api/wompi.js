const crypto = require("crypto");
const express = require("express");
const { supabaseAdmin } = require("../conexion");
const requireUser = require("../middleware/requireUser");
const { enlaceDescarga } = require("../lib/almacenamiento");

const router = express.Router();

const sha256 = (texto) => crypto.createHash("sha256").update(texto).digest("hex");

// Las llaves de prueba (pub_test_) usan el sandbox; las de producción, la API real
const apiWompi = () =>
  (process.env.WOMPI_PUBLIC_KEY || "").startsWith("pub_prod_")
    ? "https://production.wompi.co/v1"
    : "https://sandbox.wompi.co/v1";

// Cuánto dura cada enlace de descarga (se genera uno nuevo cada vez que se piden)
const DURACION_DESCARGA_SEG = 60 * 60;

// Guarda en el pedido el estado que reporta Wompi para una transacción.
// La usan tanto el webhook como la consulta de la página de confirmación.
async function aplicarTransaccion(t) {
  const { data: pedido, error } = await supabaseAdmin
    .from("pedidos")
    .select("*")
    .eq("referencia", t.reference)
    .maybeSingle();

  if (error) throw error;
  if (!pedido) return null;

  let estado = t.status;
  // Un pago aprobado solo cuenta si coincide con lo que cobramos
  if (estado === "APPROVED" && (Number(t.amount_in_cents) !== Number(pedido.amount_in_cents) || t.currency !== pedido.moneda)) {
    console.warn(`Wompi: monto no coincide en ${t.reference}`);
    estado = "MONTO_INVALIDO";
  }
  // Un pedido aprobado no vuelve atrás
  if (pedido.estado === "APPROVED") estado = "APPROVED";

  const cambios = {
    estado,
    transaccion_id: t.id,
    email: t.customer_email || pedido.email,
    updated_at: new Date().toISOString(),
  };

  const { data: actualizado, error: updateError } = await supabaseAdmin
    .from("pedidos")
    .update(cambios)
    .eq("referencia", pedido.referencia)
    .select("*")
    .single();

  if (updateError) throw updateError;
  return actualizado;
}

// Datos del pedido que ve el comprador; con enlaces de descarga si está aprobado
async function pedidoParaCliente(pedido) {
  const resultado = {
    estado: pedido.estado,
    referencia: pedido.referencia,
    transaccion_id: pedido.transaccion_id,
    fecha: pedido.created_at,
    total: Number(pedido.amount_in_cents) / 100,
    moneda: pedido.moneda,
    beats: pedido.beats.map(({ id_beat, nombre_beat, precio }) => ({ id_beat, nombre_beat, precio })),
  };

  if (pedido.estado !== "APPROVED") return resultado;

  const { data: beats, error } = await supabaseAdmin
    .from("beats")
    .select("id_beat, nombre_beat, url_beat, archivo_beat, imagen_beat")
    .in("id_beat", pedido.beats.map((b) => b.id_beat));
  if (error) throw error;

  resultado.beats = await Promise.all(
    resultado.beats.map(async (comprado) => {
      const beat = beats.find((b) => b.id_beat === comprado.id_beat);
      if (!beat) return { ...comprado, descarga: null };
      return {
        ...comprado,
        imagen_beat: beat.imagen_beat,
        descarga: await enlaceDescarga(beat, comprado.nombre_beat, DURACION_DESCARGA_SEG),
      };
    })
  );
  return resultado;
}

// POST /api/wompi/firma  { beatIds: [...] }   (requiere sesión)
// Calcula el total con los precios de la base de datos (no con los del cliente),
// crea el pedido a nombre del usuario y devuelve la referencia + firma de integridad.
router.post("/firma", requireUser, async (req, res) => {
  try {
    const { WOMPI_PUBLIC_KEY, WOMPI_INTEGRITY_SECRET } = process.env;
    if (!WOMPI_PUBLIC_KEY || !WOMPI_INTEGRITY_SECRET) {
      return res.status(500).json({ error: "Wompi no está configurado en el servidor" });
    }

    const beatIds = Array.isArray(req.body?.beatIds) ? [...new Set(req.body.beatIds)] : [];
    if (beatIds.length === 0) {
      return res.status(400).json({ error: "El carrito está vacío" });
    }

    const { data: beats, error } = await supabaseAdmin
      .from("beats")
      .select("id_beat, nombre_beat, precio, disponible_beat")
      .in("id_beat", beatIds);

    if (error) throw error;
    if (!beats || beats.length !== beatIds.length) {
      return res.status(400).json({ error: "Alguno de los beats ya no existe" });
    }
    if (beats.some((b) => b.disponible_beat === false)) {
      return res.status(400).json({ error: "Alguno de los beats ya no está disponible" });
    }

    const total = beats.reduce((acc, b) => acc + (Number(b.precio) || 0), 0);
    const amountInCents = Math.round(total * 100);
    if (amountInCents <= 0) {
      return res.status(400).json({ error: "El total debe ser mayor a 0" });
    }

    const currency = "COP";
    const reference = `beats-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;

    const { error: insertError } = await supabaseAdmin.from("pedidos").insert({
      referencia: reference,
      usuario_id: req.user.id,
      beats: beats.map(({ id_beat, nombre_beat, precio }) => ({ id_beat, nombre_beat, precio })),
      amount_in_cents: amountInCents,
      moneda: currency,
      email: req.user.email,
    });
    if (insertError) throw insertError;

    const integrity = sha256(`${reference}${amountInCents}${currency}${WOMPI_INTEGRITY_SECRET}`);

    res.json({ reference, amountInCents, currency, integrity, publicKey: WOMPI_PUBLIC_KEY });
  } catch (err) {
    console.error("Error generando firma de Wompi:", err);
    res.status(500).json({ error: "No se pudo iniciar el pago" });
  }
});

// POST /api/wompi/eventos
// URL de eventos (webhook) que se configura en el panel de Wompi.
router.post("/eventos", async (req, res) => {
  const { WOMPI_EVENTS_SECRET } = process.env;
  const evento = req.body || {};
  const { signature, timestamp, data } = evento;

  if (!WOMPI_EVENTS_SECRET || !signature?.properties || !signature?.checksum) {
    return res.status(400).send("Evento inválido");
  }

  // checksum = sha256(valores de signature.properties + timestamp + secreto de eventos)
  const valores = signature.properties
    .map((ruta) => ruta.split(".").reduce((obj, k) => obj?.[k], data))
    .join("");
  const checksum = sha256(`${valores}${timestamp}${WOMPI_EVENTS_SECRET}`);

  if (checksum.toUpperCase() !== String(signature.checksum).toUpperCase()) {
    console.warn("Evento de Wompi con firma inválida");
    return res.status(401).send("Firma inválida");
  }

  try {
    if (evento.event === "transaction.updated" && data?.transaction) {
      const pedido = await aplicarTransaccion(data.transaction);
      console.log(`Wompi: ${data.transaction.reference} -> ${pedido?.estado ?? "pedido no encontrado"}`);
    }
    res.status(200).send("ok");
  } catch (err) {
    console.error("Error procesando evento de Wompi:", err);
    // Wompi reintenta si no recibe 200
    res.status(500).send("error");
  }
});

// GET /api/wompi/pedido/:transaccionId   (requiere sesión del comprador)
// Lo usa la página de confirmación (Wompi redirige con ?id=<transaccionId>).
// Consulta el estado directamente a Wompi, así funciona aunque el webhook aún
// no haya llegado (o no se pueda recibir, como en localhost).
router.get("/pedido/:transaccionId", requireUser, async (req, res) => {
  try {
    const respuesta = await fetch(`${apiWompi()}/transactions/${encodeURIComponent(req.params.transaccionId)}`);
    if (respuesta.status === 404) {
      return res.status(404).json({ error: "No encontramos ese pago" });
    }
    if (!respuesta.ok) throw new Error(`Wompi respondió ${respuesta.status}`);

    const { data: transaccion } = await respuesta.json();

    // Solo el dueño del pedido puede verlo (y descargar)
    const { data: propio, error } = await supabaseAdmin
      .from("pedidos")
      .select("usuario_id")
      .eq("referencia", transaccion.reference)
      .maybeSingle();
    if (error) throw error;
    if (!propio || propio.usuario_id !== req.user.id) {
      return res.status(404).json({ error: "No encontramos ese pago en tu cuenta" });
    }

    const pedido = await aplicarTransaccion(transaccion);
    res.json(await pedidoParaCliente(pedido));
  } catch (err) {
    console.error("Error consultando pedido de Wompi:", err);
    res.status(500).json({ error: "No se pudo consultar el pago" });
  }
});

// GET /api/wompi/compras   (requiere sesión)
// Todas las compras aprobadas del usuario, con enlaces de descarga nuevos.
router.get("/compras", requireUser, async (req, res) => {
  try {
    const { data: pedidos, error } = await supabaseAdmin
      .from("pedidos")
      .select("*")
      .eq("usuario_id", req.user.id)
      .eq("estado", "APPROVED")
      .order("created_at", { ascending: false });
    if (error) throw error;

    res.json(await Promise.all(pedidos.map(pedidoParaCliente)));
  } catch (err) {
    console.error("Error obteniendo compras:", err);
    res.status(500).json({ error: "No se pudieron cargar tus compras" });
  }
});

module.exports = router;
