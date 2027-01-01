// The #part of the page's URL: a link to the map as it is now. Opening the page leaves it as
// it is; each thing is added once the user changes it, and then kept up to date.
//
// It's name=value for each, joined by &, e.g.
// #colouring=jobs-offices&distance=even&map=12/51.50000/-0.12000&railways=mph&range.mph=90,125
//   colouring        the colouring, and its option if it has them
//   map              zoom/latitude/longitude of the middle of the map
//   distance         how distance from a station is coloured, when the areas are
//   railways, and only., hide., range. or show. and a colouring: see linkParts in railways.js
// Any of them can be left out: those stay as they are, or as last time.

const WRITE_DELAY_MS = 300; // browsers limit how often the URL can be changed

function decode(text) {
    try { return decodeURIComponent(text); } catch (e) { return text; }
}
// Slashes and commas are fine in a #part, and easier to read as they are.
const encode = text => encodeURIComponent(text).replace(/%2F/g, "/").replace(/%2C/g, ",");

// The URL's parts, by name.
export function readLink() {
    const parts = new Map();
    for (const part of location.hash.slice(1).split("&")) {
        const at = part.indexOf("=");
        if (at > 0) parts.set(decode(part.slice(0, at)), decode(part.slice(at + 1)));
    }
    return parts;
}

// Keeps the URL up to date with what the user changes. things has each thing that can be in
// it, in order: its name, and a function for its parts now ([[name, value],
// ...], the first by the thing's own name). Returns the function to call with a thing's name
// when the user changes it. Calls onEdited when the #part is changed by something else, such
// as a link pasted while the page is open.
export function keepLink(things, onEdited) {
    let known = location.hash; // as last written, or read by the page
    let included = new Set(readLink().keys()); // what it has, or will when next written
    let timer = null;
    function write() {
        if (location.hash !== known) return; // just edited: onEdited is about to be called
        const parts = Object.keys(things).filter(name => included.has(name)).flatMap(name => things[name]());
        const hash = `#${parts.map(part => part.map(encode).join("=")).join("&")}`;
        if (hash === known) return;
        // Replaced, so the back button still leaves the page.
        history.replaceState(null, "", hash);
        known = location.hash;
    }
    window.addEventListener("hashchange", () => {
        if (location.hash === known) return;
        known = location.hash;
        clearTimeout(timer);
        included = new Set(readLink().keys());
        onEdited();
    });
    return name => {
        included.add(name);
        clearTimeout(timer);
        timer = setTimeout(write, WRITE_DELAY_MS);
    };
}
