const { supabaseAdmin } = require("../conexion");

// Verifica el token de Supabase (Authorization: Bearer <access_token>)
// y que el usuario tenga admin = true en la tabla usuarios.
module.exports = async (req, res, next) => {
  try {
    const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (!token) return res.status(401).json({ error: "Falta el token de sesión" });

    const { data, error } = await supabaseAdmin.auth.getUser(token);
    if (error || !data?.user) {
      return res.status(401).json({ error: "Sesión inválida o expirada. Vuelve a iniciar sesión." });
    }

    const { data: perfil, error: perfilError } = await supabaseAdmin
      .from("usuarios")
      .select("admin")
      .eq("id", data.user.id)
      .single();

    if (perfilError || !perfil?.admin) {
      return res.status(403).json({ error: "No tienes permisos de administrador" });
    }

    req.user = data.user;
    next();
  } catch (err) {
    console.error("Error verificando admin:", err);
    res.status(500).json({ error: "Error verificando permisos" });
  }
};
