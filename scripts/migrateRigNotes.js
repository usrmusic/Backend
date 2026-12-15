/**
 * One-time cleanup of event rig notes for the two-layer model
 * (see src/utils/rigNotes.js): event_package.rig_notes should hold only the
 * event's own extra lines, never a copy of the equipment's rig note.
 *
 * Old rows hold a full copy taken on booking day. For each line of a copy:
 *   - in the current equipment note        -> dropped (read live instead)
 *   - just the item's own name             -> dropped
 *   - on 2+ events for the same equipment  -> dropped: an old version of the
 *                                             equipment note (e.g. a line since
 *                                             removed from the equipment)
 *   - on this one event only               -> kept as this event's extra line
 *
 * Usage (from Backend/):
 *   npx env-cmd -f .env.staging node scripts/migrateRigNotes.js [--out=report.csv]
 *   npx env-cmd -f .env.staging node scripts/migrateRigNotes.js --apply [--out=report.csv]
 *
 * Without --apply nothing is written: it only produces the report of lines
 * that would be kept as event-only extras, for review before applying.
 */

import fs from 'fs';
import prisma from '../src/utils/prismaClient.js';
import { planRigNotesCleanup, rawLines } from '../src/utils/rigNotes.js';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const outArg = args.find((a) => a.startsWith('--out='));
const outFile = outArg ? outArg.slice('--out='.length) : 'rig-notes-report.csv';

const csv = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;

const rows = await prisma.eventPackage.findMany({
  where: { rig_notes: { not: null } },
  select: {
    id: true,
    event_id: true,
    equipment_id: true,
    rig_notes: true,
    equipment: { select: { name: true, rig_notes: true } },
    events: { select: { date: true } },
  },
});

const report = [['event_id', 'event_date', 'equipment', 'kept_event_lines', 'current_equipment_note'].map(csv).join(',')];
let changed = 0;
let keptRows = 0;
for (const { row: r, kept, next } of planRigNotesCleanup(rows)) {
  if (kept.length) {
    keptRows += 1;
    report.push([
      r.event_id,
      r.events?.date ? new Date(r.events.date).toISOString().slice(0, 10) : '',
      r.equipment?.name ?? '',
      kept.join(' | '),
      rawLines(r.equipment?.rig_notes).join(' | '),
    ].map(csv).join(','));
  }
  if ((r.rig_notes ?? null) !== next) {
    changed += 1;
    if (apply) {
      await prisma.eventPackage.update({ where: { id: r.id }, data: { rig_notes: next } });
    }
  }
}

fs.writeFileSync(outFile, report.join('\n') + '\n');
console.log(`Rows with rig notes:        ${rows.length}`);
console.log(`Rows keeping event lines:   ${keptRows} (listed in ${outFile})`);
console.log(`Rows ${apply ? 'updated' : 'that would change'}: ${changed}`);
if (!apply) console.log('Dry run: nothing written. Re-run with --apply after reviewing the report.');
await prisma.$disconnect();
