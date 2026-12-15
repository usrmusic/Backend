// Rig notes have two layers:
//   1. the equipment's rig note — the master checklist, read live from
//      `equipment.rig_notes` and never copied onto events;
//   2. extra lines for one event only — stored in `event_package.rig_notes`.
//
// What an event shows for an item is (1) followed by (2). So editing the
// equipment's note reaches every event instantly with no bulk updates, and a
// line added on one event stays on that event only.
//
// Older data stored a full copy of the equipment note in event_package. On
// save (storedEventRigNotes) and on read (combineRigNotes) any line that is
// already in the equipment note is ignored, so a full copy behaves exactly
// like "no extra lines". scripts/migrateRigNotes.js cleans the stored copies.

const normLine = (s) =>
  String(s)
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

// Raw (display) lines: <br> becomes a line break, blank lines dropped.
export const rawLines = (s) =>
  String(s ?? "")
    .replace(/<br\s*\/?>/gi, "\n")
    .split(/\r\n|\n|\r/)
    .map((l) => l.trim())
    .filter((l) => normLine(l));

// Lines of `note` that aren't in the equipment note and aren't just the
// item's own name, without duplicates.
export const extraLines = (note, equipmentNote, itemName) => {
  const skip = new Set(rawLines(equipmentNote).map(normLine));
  const name = normLine(itemName ?? "");
  if (name) skip.add(name);
  const out = [];
  for (const line of rawLines(note)) {
    const k = normLine(line);
    if (skip.has(k)) continue;
    skip.add(k);
    out.push(line);
  }
  return out;
};

// The value to store on event_package.rig_notes for an incoming note: only
// this event's extra lines, or null when it has none.
export const storedEventRigNotes = (note, equipmentNote, itemName) => {
  const extras = extraLines(note, equipmentNote, itemName);
  return extras.length ? extras.join("\n") : null;
};

// What an event shows for an item: equipment note, then the event's extras.
//   rig_notes        combined text (what screens and prints show)
//   rig_notes_event  the event's own extra lines only (null if none)
export const combineRigNotes = (eventNote, equipmentNote, itemName) => {
  const name = normLine(itemName ?? "");
  const base = rawLines(equipmentNote).filter((l) => normLine(l) !== name);
  const extras = extraLines(eventNote, equipmentNote, itemName);
  const all = [...base, ...extras];
  return {
    rig_notes: all.length ? all.join("\n") : null,
    rig_notes_event: extras.length ? extras.join("\n") : null,
  };
};

// Applies combineRigNotes to an event_package row that has `equipment`
// loaded (with name and rig_notes).
export const withCombinedRigNotes = (pkg) => {
  if (!pkg) return pkg;
  const { rig_notes, rig_notes_event } = combineRigNotes(
    pkg.rig_notes,
    pkg.equipment?.rig_notes,
    pkg.equipment?.name,
  );
  return { ...pkg, rig_notes, rig_notes_event };
};

// After an enquiry is created or updated, keep only each item's extra lines
// in event_package.rig_notes. Writes only the rows that actually change.
export const normalizeEventRigNotes = async (db, eventId) => {
  const pkgs = await db.eventPackage.findMany({
    where: { event_id: Number(eventId) },
    select: {
      id: true,
      rig_notes: true,
      equipment: { select: { name: true, rig_notes: true } },
    },
  });
  for (const p of pkgs) {
    const stored = storedEventRigNotes(p.rig_notes, p.equipment?.rig_notes, p.equipment?.name);
    if ((p.rig_notes ?? null) !== stored) {
      await db.eventPackage.update({ where: { id: p.id }, data: { rig_notes: stored } });
    }
  }
};

// One-time cleanup plan for old rows (scripts/migrateRigNotes.js).
// rows: [{ id, event_id, equipment_id, rig_notes, equipment: { name, rig_notes } }]
// Returns [{ row, next, kept }] where `next` is the value to store and `kept`
// the lines kept as this event's own. A leftover line (not in the current
// equipment note, not the item name) found on 2+ events for the same
// equipment is an old version of the equipment note and is dropped; a line
// found on one event only was added for that event and is kept.
export const planRigNotesCleanup = (rows) => {
  const leftover = new Map();
  const spread = new Map();
  for (const r of rows) {
    const lines = extraLines(r.rig_notes, r.equipment?.rig_notes, r.equipment?.name);
    leftover.set(r, lines);
    for (const l of lines) {
      const key = `${r.equipment_id}|${normLine(l)}`;
      if (!spread.has(key)) spread.set(key, new Set());
      spread.get(key).add(String(r.event_id));
    }
  }
  return rows.map((r) => {
    const kept = leftover
      .get(r)
      .filter((l) => spread.get(`${r.equipment_id}|${normLine(l)}`).size < 2);
    return { row: r, kept, next: kept.length ? kept.join("\n") : null };
  });
};
