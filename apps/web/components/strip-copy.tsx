"use client";

/* The original SVG gradients stay in the document. Both copies can use them. */
function copyCards(copy: HTMLDivElement | null) {
  if (!copy?.parentElement) return;
  const cards = [...copy.parentElement.children].filter((card) => card !== copy);
  copy.replaceChildren(...cards.map((card) => card.cloneNode(true)));
  copy.querySelectorAll("svg defs").forEach((defs) => defs.remove());
}

export function StripCopy() {
  return <div ref={copyCards} className="strip-clone contents" aria-hidden="true" />;
}
