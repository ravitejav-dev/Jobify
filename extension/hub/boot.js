// Applies the saved theme before styles paint, for the web app and the extension Hub.
try {
  const theme = localStorage.getItem("jobify.theme");
  if (theme) document.documentElement.dataset.theme = theme;
} catch {
  // Storage can be unavailable; the system theme is used instead.
}
