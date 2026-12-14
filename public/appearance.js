// Apply the last known appearance before styles and React load.
(() => {
  let preference = {};
  try {
    preference = JSON.parse(localStorage.getItem("hearth.appearance") || "{}");
  } catch {
    // Storage may be unavailable or contain malformed data.
  }
  const mode = ["system", "light", "dark"].includes(preference?.theme)
    ? preference.theme : "system";
  const palette = ["indigo", "hearth", "pine"].includes(preference?.palette)
    ? preference.palette : "indigo";
  const light = typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: light)").matches;
  document.documentElement.dataset.theme = mode === "system" ? (light ? "light" : "dark") : mode;
  document.documentElement.dataset.palette = palette;
})();
