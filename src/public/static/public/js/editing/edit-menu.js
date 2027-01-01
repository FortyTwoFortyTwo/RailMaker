// The menu a right-click on the map opens (or a long press, on a touch screen).

import { map, mapEl } from "../common/basemap.js";

const menu = L.DomUtil.create("div", "map-panel edit-menu", mapEl);
menu.setAttribute("role", "menu");
menu.hidden = true;
L.DomEvent.disableClickPropagation(menu);
L.DomEvent.disableScrollPropagation(menu);
let items = [];
let dismissed = false; // whether the press under way closed the menu

// Whether a click on the map only closed the menu, so it shouldn't do anything else.
export const justDismissed = () => dismissed;

export function closeMenu() {
    menu.hidden = true;
}

// Opens it at a place on the map (a Leaflet point), with [{ icon, label, go }, ...], and null for
// a line between two of them.
export function openMenu({ x, y }, entries) {
    items = entries;
    menu.innerHTML = entries.map((item, i) => !item ? "<hr>"
        : `<button type="button" role="menuitem" data-item="${i}"><i class="fa-solid fa-fw ${item.icon}" aria-hidden="true"></i> ${item.label}</button>`).join("");
    menu.hidden = false;
    // Kept on the map.
    const size = map.getSize();
    menu.style.left = `${Math.max(0, Math.min(x, size.x - menu.offsetWidth - 4))}px`;
    menu.style.top = `${Math.max(0, Math.min(y, size.y - menu.offsetHeight - 4))}px`;
    menu.querySelector("button").focus({ preventScroll: true });
}

menu.addEventListener("click", e => {
    const button = e.target.closest("[data-item]");
    if (!button) return;
    closeMenu();
    items[button.dataset.item].go();
});
menu.addEventListener("contextmenu", e => e.preventDefault());
menu.addEventListener("keydown", e => {
    e.stopPropagation(); // not for the map, or the tool in use
    if (e.key === "Escape" || e.key === "Tab") {
        closeMenu();
        map.getContainer().focus({ preventScroll: true });
    }
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const buttons = [...menu.querySelectorAll("button")];
    buttons[(buttons.indexOf(document.activeElement) + step + buttons.length) % buttons.length].focus();
});
document.addEventListener("pointerdown", e => {
    dismissed = !menu.hidden && !menu.contains(e.target);
    if (dismissed) closeMenu();
}, true);
map.on("movestart zoomstart resize", closeMenu);
