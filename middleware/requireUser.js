const { supabaseAdmin } = require("../conexion");

// Verifica el token de Supabase (Authorization: Bearer <access_token>)
// y deja al usuario en req.user. No exige ser admin.
module.exports = async (req, res, next) => {
  try {
    const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (!token) return res.status(401).json({ error: "Inicia sesión para continuar" });

    const { data, error } = await supabaseAdmin.auth.getUser(token);
    if (error || !data?.user) {
      return res.status(401).json({ error: "Sesión inválida o expirada. Vuelve a iniciar sesión." });
    }

    req.user = data.user;
    next();
  } catch (err) {
    console.error("Error verificando sesión:", err);
    res.status(500).json({ error: "Error verificando la sesión" });
  }
};
