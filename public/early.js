(() => {
  let buf = "";
  let active = true;
  const onKeyDown = (e) => {
    if (!active) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "Backspace") {
      buf = buf.slice(0, -1);
    } else if (e.key.length === 1) {
      buf += e.key;
    }
  };
  window.addEventListener("keydown", onKeyDown, true);
  window.takeEarlyKeys = () => {
    active = false;
    window.removeEventListener("keydown", onKeyDown, true);
    const out = buf;
    buf = "";
    return out;
  };
})();
