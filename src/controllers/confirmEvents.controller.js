import prisma from "../utils/prismaClient.js";
import { withCombinedRigNotes } from "../utils/rigNotes.js";
import catchAsync from "../utils/catchAsync.js";
import { serializeForJson } from "../utils/serialize.js";
import services from "../services/index.js";
import eventNoteService from "../services/eventNoteService.js";
import { getSignedGetUrl, uploadStreamToS3 } from "../utils/s3Client.js";
import { generateInvoicePdf, generateQuotePdf } from "../utils/pdfGenerator.js";
import { buildUsrLetterEmail, nl2p } from "../utils/mail/templates/usrLetterShell.js";
import sendEmail from "../utils/mail/graphMailClient.js";
import { buildUserCredentialEmail } from "../utils/mail/templates/userCredentialEmail.js";
import microsoftGraph from "../utils/microsoftGraph.js";
import { parseDate, parseTimeToUtcDate, parsePaginationParams } from "../utils/helpers.js";
import { toMoney, round2, isFullyPaid, formatMoney } from "../utils/money.js";
import AppError from "../utils/AppError.js";
import { loadPermissionsForUserId } from '../middleware/authorize.js';
import { signContractForEvent } from "../services/contractSign.service.js";
import { logActivity } from "../utils/activityLogger.js";
import dashboardService from "../services/dashboard.service.js";
const eventSvc = services.get("event");


// Confirm open enquiry: create payment + invoice + set event as confirmed
const confirmEvent = catchAsync(async (req, res) => {
  const body = req.validated || req.body || {};
  const eventId = Number(req.params.id);
  // accept `company_name` (id) per new request shape, fall back to names_id
  const namesId = Number(body.company_name || body.names_id || 0) || null;
  const depositAmount = Number(body.deposit_amount ?? body.amount ?? 0) || 0;
  const paymentData = {
    event_id: eventId,
    // EventPayment.payment_method_id is a BigInt column.
    payment_method_id: BigInt(body.payment_method_id),
    date: body.date ? new Date(body.date) : new Date(),
    amount: depositAmount,
    created_at: new Date(),
  };

  // --- Step 1: create payment ---
  const payment = await prisma.eventPayment.create({ data: paymentData });

  // --- Step 2: unique invoice number (same as Laravel do...while) ---
  let invoiceNumber;
  do {
    invoiceNumber = String(Math.floor(Math.random() * 99999) + 1).padStart(5, "0");
    var existing = await prisma.event.findFirst({ where: { invoice: Number(invoiceNumber) } });
  } while (existing);

  // --- Step 3: update event (invoice, status, names_id, deposit) ---
  const eventUpdateData = { invoice: Number(invoiceNumber), event_status_id: 2 };
  if (namesId) eventUpdateData.names_id = namesId;
  try {
    if (body.event_date) {
      const dt = toDbDate(body.event_date);
      if (dt) eventUpdateData.date = new Date(dt);
    }
  } catch (e) {}
  await prisma.event.update({ where: { id: eventId }, data: eventUpdateData });

  // --- Step 4: load packages + company VAT in parallel ---
  const [eventPackages, company] = await Promise.all([
    prisma.eventPackage.findMany({
      where: { event_id: eventId, package_type_id: { in: [BigInt(1), BigInt(2)] } },
      select: {
        id: true, event_id: true, equipment_id: true, package_type_id: true,
        sell_price: true, total_price: true, price_added_to_bill: true,
        quantity: true, notes: true, rig_notes: true,
        equipment: {
          select: {
            id: true, name: true, sell_price: true, rig_notes: true,
            equipment_properties: { include: { properties: true } },
          },
        },
      },
    }),
    namesId
      ? prisma.companyName.findUnique({ where: { id: BigInt(namesId) } }).catch(() => null)
      : Promise.resolve(null),
  ]);

  // --- Step 5: VAT update (carry total_cost in memory — no re-read needed) ---
  const currentEvent = await prisma.event.findUnique({
    where: { id: eventId },
    select: {
      total_cost_for_equipment: true,
      // Piggybacked onto this existing lookup for the "Confirmed <name> as an
      // event" note below — avoids a second round-trip just for the name.
      users_events_user_idTousers: { select: { name: true } },
    },
  });
  const baseCost = toMoney(currentEvent?.total_cost_for_equipment);
  const clientNameForNote = currentEvent?.users_events_user_idTousers?.name || "client";

  // finalCost: VAT-adjusted when the company charges VAT, else the base cost.
  // Rounded to pennies before storing — otherwise float artifacts like
  // 100*1.175 = 117.49999999999999 get written verbatim into the VARCHAR and
  // then fail the fully-paid comparison forever.
  const vatPct = (company && company.vat != null && company.vat_percentage)
    ? Number(company.vat_percentage) / 100
    : 0;
  const finalCost = round2(baseCost * (1 + vatPct));

  if (company && company.vat != null) {
    await prisma.event.update({
      where: { id: eventId },
      data: {
        total_cost_for_equipment: String(finalCost),
        event_amount_without_vat: String(round2(baseCost)),
        vat_value: String(round2(baseCost * vatPct)),
        is_vat_available_for_the_event: true,
      },
    });
  } else {
    await prisma.event.update({
      where: { id: eventId },
      data: { is_vat_available_for_the_event: false },
    });
  }

  // --- Step 6: note + fully-paid check + payment method — fire in parallel ---
  const [eventNote, totalPaymentRow, paymentWithMethod] = await Promise.all([
    eventNoteService.createNote(prisma, {
      eventId,
      notes: `Confirmed ${clientNameForNote} as an event`,
      created_by: req.user?.sub || null,
    }),
    prisma.eventPayment.aggregate({ where: { event_id: eventId }, _sum: { amount: true } }),
    prisma.eventPayment.findUnique({ where: { id: payment.id }, include: { payment_methods: true } }),
  ]);

  const totalPayment = toMoney(totalPaymentRow._sum.amount);
  // >= not ===: overpayment and a penny of float drift must still count as paid.
  const paymentSent = isFullyPaid(totalPayment, finalCost);
  await prisma.event.update({ where: { id: eventId }, data: { is_event_payment_fully_paid: paymentSent } });

  const result = {
    id: payment.id,
    event_id: payment.event_id,
    payment_method: paymentWithMethod?.payment_methods?.name || null,
    date: payment.date,
    amount: payment.amount,
    invoice_number: invoiceNumber,
    event_packages: eventPackages.map(withCombinedRigNotes),
    names_id: namesId,
    eventNotes: eventNote || null,
  };

  // Try to create a calendar event in Microsoft Graph (best-effort).
  try {
    // load event details
    const event = await prisma.event.findUnique({
      where: { id: Number(result.event_id) },
      include: { users_events_user_idTousers: true, users_events_dj_idTousers: true, venues: true },
    });
    if (event) {
      const { startIso, endIso } = microsoftGraph.combineEventDateTimes(event.date, event.start_time, event.end_time);
      const eventPackages = await prisma.eventPackage.findMany({
        where: { event_id: event.id, package_type_id: { in: [BigInt(1), BigInt(2)] } },
        select: { quantity: true, notes: true, equipment: { select: { name: true } } },
      }).catch(() => []);
      const { subject, content, location } = microsoftGraph.buildEventCalendarContent({ event, eventPackages });

      const created = await microsoftGraph
        .createEvent({ subject, content, startIso, endIso, location })
        .catch(() => null);
      if (created && created.id) {
        // Persist the Graph event id in microsoft_events — this is what
        // updateEvent()/deleteEvent() look up later (via
        // prisma.microsoftEvent.findFirst/findMany on event_id) to know
        // which Outlook event to patch or remove. The event note below is
        // just a human-readable audit trail; it was previously the ONLY
        // place this id was recorded, which meant updates/cancellations
        // could never find it and silently never synced.
        await prisma.microsoftEvent
          .create({
            data: {
              event_id: BigInt(event.id),
              microsoft_event_id: String(created.id),
              created_at: new Date(),
              updated_at: new Date(),
            },
          })
          .catch((e) => {
            console.error(
              "[confirmEventsController] failed to persist microsoft_events row",
              e?.message || e,
            );
          });
        // Internal audit trail only — Laravel never surfaces this raw Graph
        // id to staff/clients, and it was cluttering the user-facing Notes
        // feed as an unreadable string. logActivity writes to the separate
        // activity_log table instead of the event's own Notes list.
        await logActivity(prisma, {
          log_name: "calendar event synced",
          description: `Outlook calendar event created for event #${event.id}`,
          subject_type: "Event",
          subject_id: Number(event.id),
          causer_id: req.user?.sub || null,
          properties: { microsoft_event_id: String(created.id) },
        }).catch(() => {});
      }
    }
  } catch (e) {
    console.error(
      "[enquiryController] microsoft graph create failed",
      e?.message || e,
    );
  }
  // Client email on confirm — parity with Laravel's EventBooked ->
  // SendCredentialsToClient listener, which is the ONLY email Laravel sends
  // automatically at this point. Laravel's confirmation email and invoice
  // email are separate, manually-triggered actions (staff clicking "Send"/
  // "Send Invoice" on the confirmed event) — sending them automatically
  // here was extra behavior beyond Laravel that this removes for parity.
  try {
    const event = await prisma.event.findUnique({
      where: { id: Number(result.event_id) },
      include: { users_events_user_idTousers: true },
    });
    const user = event?.users_events_user_idTousers || null;

    // Matches Laravel's SendCredentialsToClient exactly: sends unconditionally
    // on every confirmation, not just the client's first ever event — Laravel
    // never checks whether a password was already sent before.
    if (user && user.email) {
      // Static USR wordmark — Laravel's version of this email always showed
      // this same logo regardless of company, this one had none at all.
      const credLogoUrl = await getSignedGetUrl("brand/usr-logo-dark.png").catch(() => null);
      const { subject: credSubject, html: credHtml } = buildUserCredentialEmail({
        name: user.name || "Client",
        email: user.email,
        password: user.password_text,
        loginUrl: process.env.FRONTEND_URL || "https://www.usrmusic.com/login",
        logoUrl: credLogoUrl,
        company,
      });
      await sendEmail({ to: [user.email], subject: credSubject, html: credHtml }).catch(
        (e) => {
          console.error("[confirmEventsController] send credentials email failed", e?.message || e);
        },
      );
    }
  } catch (e) {
    console.error(
      "[enquiryController] send confirm emails failed",
      e?.message || e,
    );
  }

  await logActivity(prisma, {
    log_name: "event confirmed",
    description: `Event #${eventId} confirmed`,
    subject_type: "Event",
    subject_id: eventId,
    causer_id: req.user?.sub || null,
    properties: {
      deposit_amount: depositAmount,
      invoice_number: invoiceNumber,
      total_cost_for_equipment: finalCost,
    },
  });

  // Confirming sets total_cost_for_equipment and the event_package rows for
  // the first time — without this, `profit` stays null on Dashboard/Admin
  // Report until the next nightly recalculation cron.
  dashboardService.recalculateProfits({ eventIds: [eventId] }).catch((e) => {
    console.error("[confirmEvent] recalculateProfits failed", e?.message || e);
  });

  res.json(serializeForJson({ success: true, data: result }));
});
const sendEventConfirmationEmail = catchAsync(async (req, res) => {
  // payload may be nested under `body` when validated by Joi
  const payload =
    req.validated && req.validated.body
      ? req.validated.body
      : req.body && req.body.body
        ? req.body.body
        : req.body || {};

  const event_id = Number(payload.event_id || req.params.id || payload.id);
  const bodyText = String(payload.body || "");
  const subject = String(payload.subject || `Event #${event_id} Confirmation`);
  const companyId = payload.company_name_id
    ? Number(payload.company_name_id)
    : null;

  if (!event_id) return res.status(400).json({ error: "event_id_required" });

  const event = await prisma.event.findUnique({
    where: { id: event_id },
    include: { users_events_user_idTousers: true, venues: true, event_payments: true },
  });

  if (!event) return res.status(404).json({ error: "event_not_found" });

  const user = event.users_events_user_idTousers || null;
  const to = user?.email || payload.email || null;

  let companyDetails = null;
  if (companyId) {
    companyDetails = await prisma.companyName
      .findUnique({ where: { id: BigInt(companyId) } })
      .catch(() => null);
  }

  const firstName = user?.name || "Client";
  const logoUrl = companyDetails?.company_logo
    ? await getSignedGetUrl(String(companyDetails.company_logo)).catch(() => null)
    : null;
  const clientHtml = buildUsrLetterEmail({
    name: firstName,
    bodyHtml: nl2p(bodyText),
    company: companyDetails,
    logoUrl,
  });

  try {
    if (to)
      await sendEmail({ to: [to], subject, html: clientHtml }).catch(() => {});
  } catch (e) {
    console.error(
      "[sendEventConfirmationEmail] sendEmail failed",
      e?.message || e,
    );
  }

  // create store note
  await eventNoteService
    .createNote(prisma, {
      eventId: event_id,
      notes: `Email Sent - ${companyDetails?.name || ""}`,
      created_by: req.user?.sub || null,
    })
    .catch(() => {});

  const latestNote = await prisma.eventNote
    .findFirst({ where: { event_id }, orderBy: { id: "desc" } })
    .catch(() => null);

  const userData = user ? { name: user.name, email: user.email } : null;

  res.json(
    serializeForJson({
      success: true,
      data: userData,
      eventNotes: latestNote || null,
    }),
  );
});

// Row-level ownership backstop matching the legacy Laravel CRM's
// getConfirmedEvents() scoping (ConfirmedEventsController.php:154-169): Staff/DJ
// only ever see events they're assigned to, a Client only their own bookings.
// This guards against a Client/Staff account ever being misconfigured with the
// "confirm event"/"complete event" permission in the live roles UI — the route
// permission alone would otherwise return every client's data to them.
async function applyOwnershipScope(where, req) {
  const sub = req.user && (req.user.sub || req.user.sub || req.user.email);
  let requesterId = null;
  if (typeof sub === "number" || /^[0-9]+$/.test(String(sub))) requesterId = Number(sub);
  if (!requesterId && req.user && req.user.email) {
    const uu = await prisma.user.findUnique({ where: { email: String(req.user.email) }, select: { id: true } });
    if (uu) requesterId = Number(uu.id);
  }
  if (!requesterId) return where;

  const requester = await prisma.user.findUnique({ where: { id: requesterId }, select: { role_id: true } });
  const roleId = requester ? Number(requester.role_id) : null;

  if (roleId === 3) return { ...where, dj_id: requesterId };
  if (roleId === 4) return { ...where, user_id: requesterId };
  return where;
}

// Event picker for the confirmed-events page's own Select — deliberately NOT
// the /rig-list/drop-down endpoint (which the frontend used to reuse). That
// endpoint requires the "rig list" permission and is hard-blocked for Client,
// so a Client account could never populate this dropdown to find their own
// event. This one is scoped the same way as listConfirmEvents/listCompleted
// above, so Admin sees everything, Staff sees their assigned events, and
// Client sees their own — no rig-list permission involved.
const listEventsDropdown = catchAsync(async (req, res) => {
  // Confirmed Events' own picker — only Confirmed events belong here, for
  // every role. Completed events have their own page/dropdown; including
  // status 3 here let Completed events leak into this picker for everyone.
  //
  // Optional `?include_cancelled=true` also pulls in Cancelled events (so a
  // cancelled event can be found and re-confirmed from this same picker).
  // Every existing caller that omits the param keeps today's status-2-only
  // behavior unchanged.
  //
  // `?include_completed=true` — the Confirmed Events detail page is reused
  // to VIEW a Completed event too (navigated here as ?from=completed from
  // the Completed Events list), but this dropdown was always status-2-only,
  // so a completed event's id never matched any option and the Select fell
  // back to showing the bare numeric id instead of a name/venue/date label.
  const includeCancelled = ["true", "1", "yes"].includes(
    String(req.query?.include_cancelled || "").toLowerCase(),
  );
  const includeCompleted = ["true", "1", "yes"].includes(
    String(req.query?.include_completed || "").toLowerCase(),
  );

  let statusIds = [2];
  if (includeCancelled) {
    try {
      const statusRow = await prisma.event_statuses.findFirst({ where: { status: "CANCELLED" } });
      if (statusRow && statusRow.id) statusIds.push(Number(statusRow.id));
    } catch (e) {
      // ignore — falls back to confirmed-only
    }
  }
  if (includeCompleted) statusIds.push(3);

  let where = { event_status_id: statusIds.length > 1 ? { in: statusIds } : statusIds[0] };
  where = await applyOwnershipScope(where, req);

  const events = await prisma.event.findMany({
    where,
    orderBy: { date: "desc" },
    take: 200,
    select: {
      id: true,
      date: true,
      event_status_id: true,
      venues: { select: { id: true, venue: true } },
      users_events_user_idTousers: { select: { id: true, name: true } },
    },
  });

  res.json(serializeForJson({ data: events }));
});

const listConfirmEvents = catchAsync(async (req, res) => {
  const q = req.query || {};
  const search = String(q.search || "").trim();
  const { page, limit } = parsePaginationParams(q);

  let where = { event_status_id: 2 };
  where = await applyOwnershipScope(where, req);
  if (search) {
    where.OR = [
      { usr_name: { contains: search } },
      { venues: { is: { venue: { contains: search } } } },
      { users_events_user_idTousers: { is: { name: { contains: search } } } },
    ];
  }

  const total = await eventSvc.model.count({ where });

  const events = await eventSvc.list({
    filter: where,
    page,
    perPage: limit,
    sort: "date:asc",
    select: {
      id: true,
      date: true,
      users_events_user_idTousers: { select: { name: true } },
      venues: { select: { venue: true } },
    },
  });

  const meta = { total, page, perPage: limit, totalPages: Math.ceil(total / limit) };

  res.json(serializeForJson({ success: true, data: events, meta }));
});

const listCompletedConfirmEvents = catchAsync(async (req, res) => {
  const q = req.query || {};
  const search = String(q.search || "").trim();
  const paymentStatus = String(q.paymentStatus || q.paymentstatus || "").trim().toLowerCase();
  const { page, limit } = parsePaginationParams(q);

  const eventId = Number(q.id) || null;

  // Completed (3) AND Cancelled (4) live on this page: the header search,
  // dashboard widgets and calendar all route both statuses here (there is no
  // separate cancelled-events page), but this used to filter status 3 only,
  // so a cancelled event could never appear and the redirect landed on an
  // empty table.
  let where = { event_status_id: { in: [3, 4] } };
  where = await applyOwnershipScope(where, req);
  if (paymentStatus) {
    if (paymentStatus === "completed") {
      where.is_event_payment_fully_paid = true;
    } else if (paymentStatus === "pending") {
      where.is_event_payment_fully_paid = false;
    }
  }
  if (eventId) {
    // Exact event, from a header-search / dashboard / calendar redirect. Wins
    // over the text search: the redirect's display name is often the couple
    // name, which this search never matched, so the table came back empty.
    where.id = eventId;
  } else if (search) {
    where.OR = [
      { usr_name: { contains: search } },
      { couple_name: { contains: search } },
      { venues: { is: { venue: { contains: search } } } },
      { users_events_user_idTousers: { is: { name: { contains: search } } } },
      { users_events_user_idTousers: { is: { email: { contains: search } } } },
    ];
  }

  const total = await prisma.event.count({ where });

  const events = await prisma.event.findMany({
    where,
    select: {
      id: true,
      date: true,
      event_status_id: true,
      users_events_user_idTousers: { select: { name: true, email: true, contact_number: true } },
      venues: { select: { venue: true } },
      event_payments: { select: { amount: true, date: true } },
      total_cost_for_equipment: true,
      is_event_payment_fully_paid: true,
      // event_cost: true,
    },
    orderBy: { date: "asc" },
    skip: (page - 1) * limit,
    take: limit,
  });

   // Enrich events with payment summary: total paid, last payment date, remaining amount
  const enriched = (events || []).map((e) => {
    const payments = Array.isArray(e.event_payments) ? e.event_payments : [];
    const totalPaid = payments.reduce((s, p) => s + (Number(p.amount || 0) || 0), 0);
    let lastDate = null;
    for (const p of payments) {
      if (!p || !p.date) continue;
      const d = new Date(p.date);
      if (!lastDate || d > lastDate) lastDate = d;
    }
    const totalCost = e.total_cost_for_equipment ? Number(e.total_cost_for_equipment) : 0;
    const remaining = Math.max(0, totalCost - totalPaid);
    return {
      ...e,
      payment_paid: totalPaid,
      payment_paid_date: lastDate ? lastDate.toISOString() : null,
      payment_remaining: remaining,
    };
  });

  const meta = { total, page, perPage: limit, totalPages: Math.ceil(total / limit) };
  res.json(serializeForJson({ success: true, data: enriched, meta }));

  // res.json(serializeForJson({ success: true, data: events }));
});

const getConfirmEvent = catchAsync(async (req, res) => {
  const event_id = Number(req.params.id);
  if (!event_id) return res.status(400).json({ error: "invalid_id" });

  // Independent reads — fan out in parallel without an interactive transaction
  // (transactions force a single connection slot and were exhausting the pool).
  const [event, globalFiles, notes, todos] = await Promise.all([
    prisma.event.findUnique({
      where: { id: event_id },
      include: {
        users_events_user_idTousers: { select: { id: true, name: true, email: true, profile_photo: true, contact_number: true } },
        users_events_dj_idTousers: { select: { id: true, name: true } },
        venues: true,
        event_package: { include: { equipment: true } },
        event_payments: true,
        file_uploads: { include: { users: { select: { id: true, name: true, email: true, profile_photo: true, contact_number: true } }, events: true } },
        contracts: { include: { signatures: true } },
      },
    }),
    prisma.fileUpload.findMany({ where: { event_id: null, general: true }, include: { users: { select: { id: true, name: true, email: true, profile_photo: true, contact_number: true } }, events: true } }),
    prisma.eventNote.findMany({ where: { event_id }, orderBy: { id: 'asc' } }),
    prisma.todos.findMany({ where: { event_id }, orderBy: { id: 'asc' } }),
  ]);

  if (!event) return res.status(404).json({ error: "event_not_found" });

  // Authorization: ensure requester may view this confirmed event
  let isAdmin = false;
  try {
    // determine requesting user id
    const sub = req.user && (req.user.sub || req.user.sub || req.user.email);
    let requesterId = null;
    if (typeof sub === 'number' || /^[0-9]+$/.test(String(sub))) requesterId = Number(sub);
    if (!requesterId && req.user && req.user.email) {
      const uu = await prisma.user.findUnique({ where: { email: String(req.user.email) }, select: { id: true } });
      if (uu) requesterId = Number(uu.id);
    }

    const perms = requesterId ? await loadPermissionsForUserId(requesterId) : new Set();
    isAdmin = perms && (perms.has('manage_all') || perms.has('super_admin'));
    const hasViewConfirmed = perms && (perms.has('view_confirmed_events') || perms.has('view_confirmed_event') || perms.has('confirm event'));

    let allowed = false;
    if (isAdmin || hasViewConfirmed) allowed = true;
    // client owning the event
    if (!allowed && event.users_events_user_idTousers && event.users_events_user_idTousers.id && requesterId && Number(event.users_events_user_idTousers.id) === Number(requesterId)) allowed = true;
    // dj/creator/assigned - fetch lightweight membership info
    if (!allowed && requesterId) {
      try {
        const meta = await prisma.event.findUnique({ where: { id: event_id }, select: { dj_id: true, created_by: true, users_events_dj_idTousers: { select: { id: true } } } });
        if (meta) {
          if (meta.dj_id && Number(meta.dj_id) === Number(requesterId)) allowed = true;
          if (meta.created_by && Number(meta.created_by) === Number(requesterId)) allowed = true;
          if (!allowed && Array.isArray(meta.users_events_dj_idTousers) && meta.users_events_dj_idTousers.some((u) => Number(u.id) === Number(requesterId))) allowed = true;
        }
      } catch (e) {}
    }

    if (!allowed) return res.status(403).json({ error: 'forbidden', details: 'missing_permission_or_not_assigned' });
  } catch (e) {
    // if permission check fails unexpectedly, deny access
    return res.status(403).json({ error: 'forbidden', details: 'authorization_error' });
  }

  // merge global files with event uploads
  event.file_uploads = (Array.isArray(event.file_uploads) ? event.file_uploads : []).concat(globalFiles || []);

  // merged presign pipeline: contracts (pdf + signatures), company admin signature, contract_pdf_url (best-effort)
  try {
    const presignTasks = [];

    // contracts and their signatures
    if (Array.isArray(event.contracts)) {
      for (const contract of event.contracts) {
        if (contract?.signed_pdf_path) {
          presignTasks.push(
            getSignedGetUrl(String(contract.signed_pdf_path))
              .then((url) => {
                contract.signed_pdf_url = url;
              })
              .catch(() => {
                contract.signed_pdf_url = null;
              }),
          );
        }
        if (Array.isArray(contract.signatures)) {
          for (const sig of contract.signatures) {
            if (sig?.signature_path) {
              presignTasks.push(
                getSignedGetUrl(String(sig.signature_path))
                  .then((url) => {
                    sig.signature_url = url;
                  })
                  .catch(() => {
                    sig.signature_url = null;
                  }),
              );
            }
          }
        }
      }
    }

    // company fetch + admin signature
    if (event.names_id) {
      const companyPromise = prisma.companyName
        .findUnique({ where: { id: BigInt(event.names_id) } })
        .catch(() => null)
        .then(async (company) => {
          if (!company) return null;
          if (company.admin_signature) {
            try {
              company.admin_signature_url = await getSignedGetUrl(String(company.admin_signature));
            } catch {
              company.admin_signature_url = null;
            }
          }
          return company;
        })
        .then((company) => {
          if (company) event.company_names = company;
        })
        .catch(() => {});
      presignTasks.push(companyPromise);
    }

    // contract_pdf_url
    if (event.contract_pdf_url) {
      presignTasks.push(
        (async () => {
          try {
            let key = null;
            try {
              const u = new URL(String(event.contract_pdf_url));
              key = u.pathname.replace(/^\//, "");
            } catch {
              key = String(event.contract_pdf_url);
            }
            if (key) {
              try {
                const signed = await getSignedGetUrl(key);
                event.contract_pdf_url = signed;
              } catch {
                // leave original
              }
            }
          } catch (e) {}
        })(),
      );
    }

    await Promise.allSettled(presignTasks);
  } catch (e) {
    // swallow presign errors (best-effort)
  }

  // attach notes and todos fetched in the transaction
  event.event_notes = notes || [];
  event.todos = todos || [];

  // Resolve created_by to a display name — events.created_by has no Prisma
  // relation (plain Int column), so the frontend was rendering the raw user
  // id ("4") verbatim instead of a name. Same class of bug as the venue/DJ/
  // client dropdowns: a bare id with no way for the client to label it.
  if (event.created_by) {
    const creator = await prisma.user
      .findUnique({ where: { id: Number(event.created_by) }, select: { id: true, name: true } })
      .catch(() => null);
    event.created_by_name = creator?.name || null;
  }

  // Rig notes: equipment note (live) + this event's own extra lines.
  if (Array.isArray(event.event_package)) {
    event.event_package = event.event_package.map(withCombinedRigNotes);
  }

  // normalize relation name for frontend: provide `event_packages` array (plural)
  try {
    event.event_packages = Array.isArray(event.event_package) ? event.event_package : [];
  } catch (e) {
    event.event_packages = [];
  }

  // Strip cost/profit-margin fields for anyone but Admin/Super Admin — matches
  // the legacy Laravel CRM, which never renders dj_cost_price_for_event/profit
  // to Staff or Client (only Admin/Super Admin's dashboard shows these
  // figures; confirmed_events.blade.php never prints them as text at all).
  // The Prisma `include` above pulls every scalar column including these, so
  // without this they'd leak straight into the JSON response even though the
  // frontend never renders them.
  if (!isAdmin) {
    delete event.dj_cost_price_for_event;
    delete event.profit;
    delete event.event_cost;
    delete event.extra_cost;
    // event.event_packages is the same array reference as event.event_package
    // (aliased above), so one pass covers both.
    if (Array.isArray(event.event_package)) {
      for (const pkg of event.event_package) {
        delete pkg.cost_price;
        if (pkg.equipment) delete pkg.equipment.cost_price;
      }
    }
  }

  res.json(serializeForJson({ success: true, data: event }));
});

const sendInvoice = catchAsync(async (req, res) => {
  const body = req.validated || req.body || {};
  const userId = Number(body.id || body.userId) || null;
  let details = Array.isArray(body.details) ? body.details : [];
  const eventId = Number(
    body.event_id || (details[0] && details[0].id) || body.eventId || 0,
  );
  if (!eventId) return res.status(400).json({ error: "event_id_required" });

  // fetch event VAT/amount fields
  const event = await prisma.event.findUnique({ where: { id: eventId } });

  // Falls back to the event's own linked company, same as sendQuote — without
  // this, an invoice sent without an explicit company_name_id in the request
  // body lost its branding (blank name, no logo) even for events that do
  // have a company assigned.
  const companyId =
    Number(body.company_name_id || body.companyNameId || event?.names_id || 0) || null;

  const enrichedDetails = details.map((d) => ({
    ...d,
    is_vat_available_for_the_event: event?.is_vat_available_for_the_event,
    event_amount_without_vat: event?.event_amount_without_vat,
    vat_value: event?.vat_value,
    total_cost_for_equipment: event?.total_cost_for_equipment,
  }));

  const user = userId
    ? await prisma.user.findUnique({ where: { id: userId } })
    : null;
  const to = user?.email || body.email || null;
  const company = companyId
    ? await prisma.companyName
        .findUnique({ where: { id: BigInt(companyId) } })
        .catch(() => null)
    : null;
  const companyName = company?.name || body.companyName || "";

  // load template
  const template = await prisma.emailContent
    .findFirst({ where: { email_name: "SEND INVOICE-CONFIRMED" } })
    .catch(() => null);
  const subject =
    body.subject || template?.subject || `Invoice for event #${eventId}`;
  let raw = body.body || template?.body || `Invoice for event ${eventId}`;
  if (raw && body.amount)
    raw = String(raw).replace("{--amount--}", String(body.amount));

  // render email/html for invoice (reuse quote renderer for layout parity)
  const fullEvent = await prisma.event
    .findUnique({
      where: { id: eventId },
      include: { users_events_user_idTousers: true, venues: true, event_payments: true },
    })
    .catch(() => null);
  const first_name =
    details[0]?.user?.name ||
    fullEvent?.users_events_user_idTousers?.name ||
    "Client";
  const contract_token =
    details[0]?.contract_token || fullEvent?.contract_token || null;

  const companyDetails = {
    company_logo:
      company?.company_logo || company?.logo || company?.brochure || null,
    name: company?.name || "",
    vat: company?.vat ?? null,
    vat_percentage: company?.vat_percentage ?? null,
    contact_name: company?.contact_name || company?.contact || null,
    address_name: company?.address_name || null,
    street: company?.street || null,
    city: company?.city || null,
    postal_code: company?.postal_code || null,
    telephone_number: company?.telephone_number || company?.telephone || null,
    email: company?.email || null,
    website: company?.website || null,
    instagram: company?.instagram || null,
    facebook: company?.facebook || null,
    bank_name: company?.bank_name || null,
    sort_code: company?.sort_code || null,
    account_number: company?.account_number || null,
  };

  // Matches Laravel's send_invoice.blade.php shell exactly — no itemised
  // pricing table (that lives in the attached PDF, not the email body).
  const invoiceLogoUrl = companyDetails.company_logo
    ? await getSignedGetUrl(String(companyDetails.company_logo)).catch(() => null)
    : null;
  const invoiceHtml = buildUsrLetterEmail({
    name: first_name,
    bodyHtml: nl2p(raw),
    company: companyDetails,
    logoUrl: invoiceLogoUrl,
  });

  // generate PDF buffer
  // Was `generatePdfBufferFromHtml(emailHtml)` — `emailHtml` is not defined
  // anywhere in this file, so every call threw ReferenceError into the catch
  // below and send-invoice has been emailing clients with no PDF attached at
  // all. Now renders the PDFKit invoice (see utils/pdfGenerator.js) directly
  // from the same event/company/line-item data `invoiceHtml` uses for the
  // email body below.
  let pdfBuffer = null;
  try {
    pdfBuffer = await generateInvoicePdf({
      event: fullEvent || event,
      companyDetails,
      enrichedDetails,
    });
  } catch (e) {
    console.error(
      "[confirmEvents.sendInvoice] PDF generation failed",
      e?.message || e,
    );
  }

  // upload PDF to S3 and get signed link
  let pdfKey = null;
  let pdfUrl = null;
  if (pdfBuffer) {
    const key = `invoices/${eventId}-${Date.now()}.pdf`;
    try {
      await uploadStreamToS3(pdfBuffer, key, "application/pdf");
      pdfKey = key;
      pdfUrl = await getSignedGetUrl(key);
    } catch (e) {
      console.error(
        "[confirmEvents.sendInvoice] PDF upload failed",
        e?.message || e,
      );
      pdfBuffer = null;
    }
  }

  // update event and send email (store S3 key, return presigned link in email)
  const result = await prisma.$transaction(async (tx) => {
    if (companyId)
      await tx.event.update({
        where: { id: eventId },
        data: { names_id: companyId, contract_pdf_url: pdfKey || undefined },
      });

    // Matches Laravel's InvoiceMail, which attaches the generated PDF
    // directly (->attachData) rather than linking to it. A link-only email
    // meant a client got nothing at all if the presigned URL ever expired or
    // failed to generate — the PDF is already sitting in memory as
    // `pdfBuffer` right here, so there's no reason not to attach it.
    const finalHtml = invoiceHtml;
    // format subject to match Laravel when company present
    const companyNameForSubject = company?.name || companyDetails?.name || "";
    const now = new Date();
    const subjectFormatted = companyNameForSubject
      ? `${companyNameForSubject} Invoice : ${String(now.getDate()).padStart(2, "0")}/${String(now.getMonth() + 1).padStart(2, "0")}/${now.getFullYear()}`
      : body.subject || template?.subject || `Invoice for event #${eventId}`;
    if (to)
      await sendEmail({
        to,
        subject: subjectFormatted,
        html: finalHtml,
        attachments: pdfBuffer
          ? [{ filename: `invoice_${eventId}.pdf`, content: pdfBuffer }]
          : undefined,
      }).catch(() => {});

    await eventNoteService.createNote(tx, {
      eventId,
      notes: `Invoice Sent - ${companyName}`,
      created_by: req.user?.sub || null,
    });
    return await tx.event.findUnique({ where: { id: eventId } });
  });

  res.json(
    serializeForJson({
      message: "Invoice sent",
      event: result,
      pdfUrl: pdfUrl || null,
    }),
  );
});

// Manual "Send Quote" from the Confirmed Events page — parity with Laravel's
// ConfirmedEventsController::sendQuoteMail. Unlike Laravel (which hardcodes
// the actual sent subject to "USR : {today}" regardless of what the modal
// shows), this sends the real SEND QUOTE-CONFIRMED template subject/body
// (with optional staff overrides), reusing the same PDFKit quote renderer
// already used for the enquiry-stage SEND QUOTE-OPEN flow (see
// enquiry.controller.js's sendQuote / utils/pdfGenerator.js), sourced from
// the confirmed event's real DB state instead of a client-supplied payload.
const sendQuote = catchAsync(async (req, res) => {
  const body = req.validated?.body || req.validated || req.body || {};
  const eventId = Number(body.id || body.event_id);
  if (!eventId) return res.status(400).json({ error: "event_id_required" });

  const event = await prisma.event
    .findUnique({
      where: { id: eventId },
      include: {
        users_events_user_idTousers: true,
        users_events_dj_idTousers: true,
        venues: true,
        event_payments: true,
      },
    })
    .catch(() => null);
  if (!event) return res.status(404).json({ error: "event_not_found" });

  const user = event.users_events_user_idTousers || null;
  const to = user?.email || null;

  const companyId =
    Number(body.company_name_id || event.names_id || 0) || null;
  const company = companyId
    ? await prisma.companyName
        .findUnique({ where: { id: BigInt(companyId) } })
        .catch(() => null)
    : null;
  const companyName = company?.name || "";

  const template = await prisma.emailContent
    .findFirst({ where: { email_name: "SEND QUOTE-CONFIRMED" } })
    .catch(() => null);

  // Actual payments received (minus refunds), not the events.deposit_amount
  // column — that column only holds a value if a deposit was entered at
  // confirm-time, so it's 0 whenever the deposit was recorded as a payment
  // afterwards instead. Matches the frontend compose-box preview.
  const paymentsSum = Array.isArray(event.event_payments)
    ? event.event_payments.reduce((s, p) => s + (Number(p.amount) || 0), 0)
    : 0;
  const refundAmount = Number(event.refund_amount) || 0;
  const depositAmount = Math.max(0, paymentsSum - refundAmount);
  const subject = body.subject || template?.subject || "Quote";
  let raw = body.body || template?.body || `Quote for event ${eventId}`;
  raw = String(raw).replace("{--amount--}", `£${depositAmount}`);

  const companyDetails = {
    company_logo:
      company?.company_logo || company?.logo || company?.brochure || null,
    name: company?.name || "",
    vat: company?.vat ?? null,
    vat_percentage: company?.vat_percentage ?? null,
    contact_name: company?.contact_name || company?.contact || null,
    address_name: company?.address_name || null,
    street: company?.street || null,
    city: company?.city || null,
    postal_code: company?.postal_code || null,
    telephone_number: company?.telephone_number || company?.telephone || null,
    email: company?.email || null,
    website: company?.website || null,
    instagram: company?.instagram || null,
    facebook: company?.facebook || null,
    admin_signature: company?.admin_signature || null,
    bank_name: company?.bank_name || null,
    sort_code: company?.sort_code || null,
    account_number: company?.account_number || null,
  };

  const firstName = user?.name || "Client";
  const logoUrl = companyDetails.company_logo
    ? await getSignedGetUrl(String(companyDetails.company_logo)).catch(() => null)
    : null;
  const emailHtml = buildUsrLetterEmail({
    name: firstName,
    bodyHtml: nl2p(raw),
    company: companyDetails,
    logoUrl,
  });

  // Same standard-package/extras split the confirmed invoice flows use —
  // sourced from the event's real event_package rows, not enquiry-stage data.
  const eventPackages = await prisma.eventPackage
    .findMany({
      where: { event_id: eventId, package_type_id: { in: [BigInt(1), BigInt(2)] } },
      include: { equipment: true, package_types: true },
    })
    .catch(() => []);
  const enrichedDetails = eventPackages.map((p) => ({
    equipment_id: p.equipment_id,
    package_type_id: p.package_type_id != null ? Number(p.package_type_id) : null,
    quantity: p.quantity || 1,
    sell_price: p.sell_price ?? p.total_price ?? null,
    total_price: p.total_price ?? null,
    notes: p.notes || null,
    equipment: p.equipment
      ? { id: p.equipment.id, name: p.equipment.name, sell_price: p.equipment.sell_price }
      : null,
    is_vat_available_for_the_event: event.is_vat_available_for_the_event,
    event_amount_without_vat: event.event_amount_without_vat,
    vat_value: event.vat_value,
    total_cost_for_equipment: event.total_cost_for_equipment,
  }));

  let pdfBuffer = null;
  try {
    pdfBuffer = await generateQuotePdf({
      event,
      companyDetails,
      enrichedDetails,
      clientName: firstName,
    });
  } catch (e) {
    console.error("[confirmEvents.sendQuote] PDF generation failed", e?.message || e);
  }

  let pdfUrl = null;
  if (pdfBuffer) {
    const key = `quotes/confirmed-${eventId}-${Date.now()}.pdf`;
    try {
      await uploadStreamToS3(pdfBuffer, key, "application/pdf");
      pdfUrl = await getSignedGetUrl(key);
    } catch (e) {
      console.error("[confirmEvents.sendQuote] PDF upload failed", e?.message || e);
      pdfBuffer = null;
    }
  }

  // Plain text link, not a second button — see enquiry.controller.js's
  // sendQuote for why (Laravel attaches this PDF rather than linking it at
  // all; "Sign Your Contract" is the one real call to action here).
  const finalHtml = pdfUrl
    ? `${emailHtml}<table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="background-color: #F2F4F6; margin: 0; padding: 0;"><tr><td align="center"><table width="600" cellpadding="0" cellspacing="0" role="presentation" style="width: 600px; background-color: #FFFFFF; margin: 0 auto; padding: 0 30px 30px;"><tr><td align="left" style="font-family:'Calibri Light',serif, 'EmojiFont', sans-serif; font-size:14px;"><a href="${pdfUrl}" style="color:#719984;">Download Quote (PDF)</a></td></tr></table></td></tr></table>`
    : emailHtml;

  if (to) {
    await sendEmail({ to, subject, html: finalHtml }).catch(() => {});
  }

  const eventNote = await eventNoteService
    .createNote(prisma, {
      eventId,
      notes: `Quote send - ${companyName}`,
      created_by: req.user?.sub || null,
    })
    .catch(() => null);

  await logActivity(prisma, {
    log_name: "quote sent",
    description: `Quote emailed for event #${eventId}`,
    subject_type: "Event",
    subject_id: eventId,
    causer_id: req.user?.sub || null,
    properties: { to: to || null, company_id: companyId },
  });

  res.json(
    serializeForJson({
      message: "Quote sent",
      pdfUrl: pdfUrl || null,
      eventNotes: eventNote || null,
    }),
  );
});

// Manual "Send Email" (labelled "Thank You" in the modal) from the Completed
// Events page — parity with Laravel's CompletedEventsController::sendThankyouMail.
// Subject and body are both staff-authored (the seeded THANKYOU EMAIL template
// body is blank), a plain letter-shell email with no PDF/pricing data. The
// client lookup deliberately does NOT filter on deleted_at — by the time an
// event is completed the client row may already be soft-deleted (see
// completeEventsJob.js), but they should still receive this email.
const sendThankYouEmail = catchAsync(async (req, res) => {
  const body = req.validated?.body || req.validated || req.body || {};
  const eventId = Number(body.id || body.event_id);
  const subject = body.subject;
  const thankYouBody = body.body;
  if (!eventId) return res.status(400).json({ error: "event_id_required" });

  const event = await prisma.event
    .findUnique({ where: { id: eventId }, include: { venues: true } })
    .catch(() => null);
  if (!event) return res.status(404).json({ error: "event_not_found" });

  const user = event.user_id
    ? await prisma.user.findUnique({ where: { id: Number(event.user_id) } }).catch(() => null)
    : null;
  const to = user?.email || null;

  let companyDetails = null;
  if (event.names_id) {
    companyDetails = await prisma.companyName
      .findUnique({ where: { id: BigInt(event.names_id) } })
      .catch(() => null);
  }
  const companyName = companyDetails?.name || "";

  const firstName = user?.name || "Client";
  const logoUrl = companyDetails?.company_logo
    ? await getSignedGetUrl(String(companyDetails.company_logo)).catch(() => null)
    : null;

  const html = buildUsrLetterEmail({
    name: firstName,
    bodyHtml: nl2p(thankYouBody),
    company: companyDetails,
    logoUrl,
  });

  if (to) {
    await sendEmail({ to: [to], subject, html }).catch(() => {});
  }

  const eventNote = await eventNoteService
    .createNote(prisma, {
      eventId,
      notes: `Thank You Email Sent - ${companyName}`,
      created_by: req.user?.sub || null,
    })
    .catch(() => null);

  await logActivity(prisma, {
    log_name: "thank you email sent",
    description: `Thank you email sent for event #${eventId}`,
    subject_type: "Event",
    subject_id: eventId,
    causer_id: req.user?.sub || null,
    properties: { to: to || null },
  });

  res.json(
    serializeForJson({
      message: "Thank you email sent",
      eventNotes: eventNote || null,
    }),
  );
});

const downloadInvoice = catchAsync(async (req, res) => {
  const params = req.validated || req.params || {};
  const eventId = Number(
    (params.params && params.params.id) || params.id || req.params.id || 0,
  );
  if (!eventId) return res.status(400).json({ error: "event_id_required" });

  const event = await prisma.event
    .findUnique({
      where: { id: eventId },
      include: { users_events_user_idTousers: true, venues: true, event_payments: true },
    })
    .catch(() => null);
  if (!event) return res.status(404).json({ error: "event_not_found" });

  // company details if present
  let companyDetails = null;
  if (event.names_id) {
    companyDetails = await prisma.companyName
      .findUnique({ where: { id: BigInt(event.names_id) } })
      .catch(() => null);
  }

  const eventPackages = await prisma.eventPackage
    .findMany({
      where: { event_id: eventId },
      include: { equipment: true },
    })
    .catch(() => []);
  const enrichedDetails = eventPackages.map((p) => ({
    equipment_id: p.equipment_id,
    package_type_id: p.package_type_id != null ? Number(p.package_type_id) : null,
    quantity: p.quantity || 1,
    sell_price: p.sell_price ?? p.total_price ?? null,
    total_price: p.total_price ?? null,
    notes: p.notes || null,
    equipment: p.equipment
      ? { id: p.equipment.id, name: p.equipment.name, sell_price: p.equipment.sell_price }
      : null,
  }));

  let pdfBuffer = null;
  try {
    pdfBuffer = await generateInvoicePdf({
      event,
      companyDetails: companyDetails || {},
      enrichedDetails,
    });
  } catch (e) {
    console.error(
      "[confirmEvents.downloadInvoice] PDF generation failed",
      e?.message || e,
    );
    return res.status(500).json({ error: "pdf_generation_failed" });
  }

  // To avoid environments that accidentally JSON-serialize Buffers,
  // return a JSON wrapper containing base64 PDF data. Frontend supports
  // both direct PDF blobs and this JSON { pdfBuffer } fallback.
  try {
    const base64 = pdfBuffer ? pdfBuffer.toString("base64") : null;
    return res.json(serializeForJson({ success: true, data: { pdfBuffer: base64, pdfUrl: null } }));
  } catch (e) {
    console.error("[confirmEvents.downloadInvoice] failed to send base64 PDF", e?.message || e);
    // Fallback: attempt to send raw buffer with PDF headers
    try {
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename=invoice-${eventId}.pdf`,
      );
      return res.send(pdfBuffer);
    } catch (err) {
      console.error("[confirmEvents.downloadInvoice] final fallback failed", err?.message || err);
      return res.status(500).json({ error: "pdf_send_failed" });
    }
  }
});

const refund = catchAsync(async (req, res) => {
  const params = req.query || {};
  const body =
    req.validated && req.validated.body ? req.validated.body : req.body || {};
  const eventId = Number(params.id || body.event_id || 0);
  const refundAmount = round2(body.refund_amount ?? body.amount);

  if (!eventId) return res.status(400).json({ error: "event_id_required" });
  if (!(refundAmount > 0)) return res.status(400).json({ error: "refund_must_be_positive" });

  const event = await prisma.event.findUnique({ where: { id: eventId } });
  if (!event) return res.status(404).json({ error: "event_not_found" });

  const previous = round2(event.refund_amount);

  const updated = await prisma.$transaction(async (tx) => {
    // Total actually received for this event — you can never refund more than
    // that (cumulatively). Without this cap, refund_amount could exceed
    // payments and drive the cancelled-event turnover/profit maths negative.
    const paidRow = await tx.eventPayment.aggregate({ where: { event_id: eventId }, _sum: { amount: true } });
    const totalPaid = toMoney(paidRow?._sum?.amount);
    const newRefund = round2(previous + refundAmount);
    if (newRefund > totalPaid) {
      throw new AppError("refund_exceeds_total_paid", 400, {
        totalPaid, alreadyRefunded: previous, requested: refundAmount,
      });
    }

    await tx.event.update({
      where: { id: eventId },
      data: {
        refund_amount: newRefund,
        // A refund means the event is no longer fully settled in the client's
        // favour — recompute rather than leaving a stale "fully paid" flag.
        is_event_payment_fully_paid: isFullyPaid(round2(totalPaid - newRefund), event.total_cost_for_equipment),
      },
    });
    await eventNoteService
      .createNote(tx, {
        eventId,
        notes: `Refund processed - ${formatMoney(refundAmount)}`,
        created_by: req.user?.sub || null,
      })
      .catch(() => {});

    await logActivity(tx, {
      log_name: "event refunded",
      description: `Event #${eventId} refund updated`,
      subject_type: "Event",
      subject_id: eventId,
      causer_id: req.user?.sub || null,
      properties: {
        event_id: eventId,
        old_refund_amount: previous,
        new_refund_amount: newRefund,
      },
    });

    return await tx.event.findUnique({ where: { id: eventId } });
  });

  res.json(serializeForJson({ success: true, data: updated }));
});

const addPayment = catchAsync(async (req, res) => {
  const params = req.params || {};
  const query = req.query || {};
  const body =  req.body || {};
  const eventId = Number(params.id || query.id || 0);
  const paymentMethodId = Number(body.payment_method_id || 0) || 0;
  const amount = round2(body.amount ?? body.payment_amount);

  if (!eventId) return res.status(400).json({ error: "event_id_required" });
  if (!paymentMethodId) return res.status(400).json({ error: "payment_method_required" });
  // Must be strictly positive — a negative/zero "payment" would corrupt the
  // paid total. (`!amount` previously let negatives through, since -500 is truthy.)
  if (!(amount > 0)) return res.status(400).json({ error: "amount_must_be_positive" });

  // parse date: accept YYYY-MM-DD or DD-MM-YYYY via parseDate, fallback to new Date()
  let dateVal = null;
  try {
    dateVal = parseDate(body.date) || (body.date ? new Date(body.date) : new Date());
  } catch (e) {
    dateVal = body.date ? new Date(body.date) : new Date();
  }

  const result = await prisma.$transaction(async (tx) => {
    const payment = await tx.eventPayment.create({
      data: {
        event_id: eventId,
        // EventPayment.payment_method_id is a BigInt column.
        payment_method_id: BigInt(paymentMethodId),
        date: dateVal instanceof Date ? dateVal : new Date(dateVal),
        amount: Number(amount),
        created_at: new Date(),
      },
    });

    // recalc total payments
    const totalPaymentRow = await tx.eventPayment.aggregate({
      where: { event_id: eventId },
      _sum: { amount: true },
    });
    const totalPayment = toMoney(totalPaymentRow && totalPaymentRow._sum && totalPaymentRow._sum.amount);

    const totalCostRow = await tx.event.findUnique({ where: { id: eventId }, select: { total_cost_for_equipment: true } });
    // isFullyPaid handles the dirty VARCHAR (incl. the literal "NaN" present in
    // the data), overpayment, and float drift — was `=== Number(varchar)`.
    const paymentSent = isFullyPaid(totalPayment, totalCostRow?.total_cost_for_equipment);

    await tx.event.update({ where: { id: eventId }, data: { is_event_payment_fully_paid: paymentSent } });

    // fetch payment with method
    const paymentWithMethod = await tx.eventPayment.findUnique({ where: { id: payment.id }, include: { payment_methods: true } }).catch(() => null);

    // create note recording payment
    await eventNoteService.createNote(tx, {
      eventId,
      notes: `Payment received - ${formatMoney(amount)}`,
      created_by: req.user?.sub || null,
    }).catch(() => {});

    await logActivity(tx, {
      log_name: "payment added",
      description: `Payment added for event #${eventId}`,
      subject_type: "Event",
      subject_id: eventId,
      causer_id: req.user?.sub || null,
      properties: {
        event_id: eventId,
        amount: Number(amount),
        payment_method_id: Number(paymentMethodId),
      },
    });

    return {
      id: payment.id,
      event_id: payment.event_id,
      payment_method: paymentWithMethod?.payment_methods?.name || null,
      date: payment.date,
      amount: payment.amount,
      total_paid: totalPayment,
      is_event_payment_fully_paid: paymentSent,
    };
  });

  res.json(serializeForJson({ success: true, data: result }));
});

// Recompute is_event_payment_fully_paid off the current sum of event_payments
// rows — shared by update/delete so an edited or removed payment can never
// leave the event's paid-status a penny out of sync with its actual rows.
async function recalcEventPaymentStatus(tx, eventId) {
  const totalPaymentRow = await tx.eventPayment.aggregate({
    where: { event_id: eventId },
    _sum: { amount: true },
  });
  const totalPayment = toMoney(totalPaymentRow && totalPaymentRow._sum && totalPaymentRow._sum.amount);

  const totalCostRow = await tx.event.findUnique({ where: { id: eventId }, select: { total_cost_for_equipment: true } });
  const paymentSent = isFullyPaid(totalPayment, totalCostRow?.total_cost_for_equipment);

  await tx.event.update({ where: { id: eventId }, data: { is_event_payment_fully_paid: paymentSent } });

  return { totalPayment, paymentSent };
}

const updatePayment = catchAsync(async (req, res) => {
  const paymentId = Number(req.params.id || 0);
  const body = req.body || {};
  if (!paymentId) return res.status(400).json({ error: "payment_id_required" });
  // EventPayment.id and .payment_method_id are BigInt columns.
  const paymentIdBig = BigInt(paymentId);

  const existing = await prisma.eventPayment.findUnique({ where: { id: paymentIdBig } });
  if (!existing) return res.status(404).json({ error: "payment_not_found" });

  const data = {};
  if (body.amount !== undefined) {
    const amount = round2(body.amount);
    if (!(amount > 0)) return res.status(400).json({ error: "amount_must_be_positive" });
    data.amount = amount;
  }
  if (body.date !== undefined) {
    let dateVal;
    try {
      dateVal = parseDate(body.date) || new Date(body.date);
    } catch (e) {
      dateVal = new Date(body.date);
    }
    data.date = dateVal instanceof Date ? dateVal : new Date(dateVal);
  }
  if (body.payment_method_id !== undefined) {
    data.payment_method_id = body.payment_method_id != null ? BigInt(body.payment_method_id) : null;
  }

  const result = await prisma.$transaction(async (tx) => {
    const payment = await tx.eventPayment.update({ where: { id: paymentIdBig }, data });
    const { totalPayment, paymentSent } = await recalcEventPaymentStatus(tx, existing.event_id);

    const paymentWithMethod = await tx.eventPayment
      .findUnique({ where: { id: payment.id }, include: { payment_methods: true } })
      .catch(() => null);

    await logActivity(tx, {
      log_name: "payment updated",
      description: `Payment #${paymentId} updated for event #${existing.event_id}`,
      subject_type: "EventPayment",
      subject_id: paymentId,
      causer_id: req.user?.sub || null,
      properties: {
        event_id: Number(existing.event_id),
        old: {
          amount: existing.amount,
          payment_method_id: existing.payment_method_id != null ? Number(existing.payment_method_id) : null,
          date: existing.date,
        },
        new: {
          amount: payment.amount,
          payment_method_id: payment.payment_method_id != null ? Number(payment.payment_method_id) : null,
          date: payment.date,
        },
      },
    });

    return {
      id: payment.id,
      event_id: payment.event_id,
      payment_method: paymentWithMethod?.payment_methods?.name || null,
      date: payment.date,
      amount: payment.amount,
      total_paid: totalPayment,
      is_event_payment_fully_paid: paymentSent,
    };
  });

  res.json(serializeForJson({ success: true, data: result }));
});

const deletePayment = catchAsync(async (req, res) => {
  const paymentId = Number(req.params.id || 0);
  if (!paymentId) return res.status(400).json({ error: "payment_id_required" });
  // EventPayment.id is a BigInt column.
  const paymentIdBig = BigInt(paymentId);

  const existing = await prisma.eventPayment.findUnique({ where: { id: paymentIdBig } });
  if (!existing) return res.status(404).json({ error: "payment_not_found" });

  const result = await prisma.$transaction(async (tx) => {
    await tx.eventPayment.delete({ where: { id: paymentIdBig } });
    const { totalPayment, paymentSent } = await recalcEventPaymentStatus(tx, existing.event_id);

    await logActivity(tx, {
      log_name: "payment deleted",
      description: `Payment #${paymentId} deleted for event #${existing.event_id}`,
      subject_type: "EventPayment",
      subject_id: paymentId,
      causer_id: req.user?.sub || null,
      properties: {
        event_id: Number(existing.event_id),
        amount: existing.amount,
        payment_method_id: existing.payment_method_id != null ? Number(existing.payment_method_id) : null,
        date: existing.date,
      },
    });

    return { total_paid: totalPayment, is_event_payment_fully_paid: paymentSent };
  });

  res.json(serializeForJson({ success: true, event_id: existing.event_id, data: result }));
});

const cancelEvent = catchAsync(async (req, res) => {
  const params = req.query || {};
  const body =
    req.validated && req.validated.body ? req.validated.body : req.body || {};
  const eventId = Number(params.id || body.event_id || 0);
  // Cancel's refund is optional (you can cancel with no refund), so 0 is valid
  // here — unlike the dedicated /refund endpoint, which requires a positive amount.
  const refundAmount = round2(body.refund_amount ?? body.amount ?? 0);
  if (refundAmount < 0) return res.status(400).json({ error: "refund_must_not_be_negative" });

  if (!eventId) return res.status(400).json({ error: "event_id_required" });

  const event = await prisma.event.findUnique({ where: { id: eventId } });
  if (!event) return res.status(404).json({ error: "event_not_found" });

  const previousRefund = round2(event.refund_amount);
  const newRefundAmount = round2(previousRefund + refundAmount);

  // Cumulative refund can never exceed what was actually paid — otherwise the
  // dashboard's cancelled-event turnover/profit adjustment (which nets
  // payments received against refund_amount) goes negative on a bookkeeping
  // error rather than a real loss.
  if (refundAmount > 0) {
    const paidAgg = await prisma.eventPayment.aggregate({
      where: { event_id: eventId },
      _sum: { amount: true },
    });
    const totalPaid = toMoney(paidAgg?._sum?.amount);
    if (newRefundAmount > totalPaid) {
      return res.status(400).json({
        error: "refund_exceeds_total_paid",
        details: { totalPaid, alreadyRefunded: previousRefund, requested: refundAmount },
      });
    }
  }

  // find CANCELLED status id if available
  let cancelledStatusId = null;
  try {
    const statusRow = await prisma.event_statuses.findFirst({
      where: { status: "CANCELLED" },
    });
    if (statusRow && statusRow.id) cancelledStatusId = statusRow.id;
  } catch (e) {
    // ignore
  }

  const updated = await prisma.$transaction(async (tx) => {
    const data = { refund_amount: newRefundAmount };
    if (cancelledStatusId) data.event_status_id = cancelledStatusId;
    await tx.event.update({ where: { id: eventId }, data });

    await eventNoteService
      .createNote(tx, {
        eventId,
        notes: `Event cancelled - refund ${formatMoney(refundAmount)}`,
        created_by: req.user?.sub || null,
      })
      .catch(() => {});

    await logActivity(tx, {
      log_name: "event cancelled",
      description: `Event #${eventId} cancelled`,
      subject_type: "Event",
      subject_id: eventId,
      causer_id: req.user?.sub || null,
      properties: {
        event_id: eventId,
        refund_amount: newRefundAmount,
      },
    });

    // best-effort: if there's a microsoft events table entry, attempt any cleanup (no-op here)
    return await tx.event.findUnique({ where: { id: eventId } });
  });
  // best-effort: delete any Microsoft calendar events and remove their DB records
  try {
    const msEvents = await prisma.microsoftEvent
      .findMany({ where: { event_id: BigInt(eventId) } })
      .catch(() => []);
    for (const me of msEvents || []) {
      try {
        if (me.microsoft_event_id) {
          await microsoftGraph
            .deleteEvent(me.microsoft_event_id)
            .catch(() => null);
        }
      } catch (e) {}
      try {
        await prisma.microsoftEvent
          .delete({ where: { id: me.id } })
          .catch(() => null);
      } catch (e) {}
    }
  } catch (e) {}

  // Matches Laravel exactly: cancelling only deletes the calendar entry
  // (EventCancelled -> CancelEventInOutlookCalendar). Notifying the client is
  // a deliberate separate manual action there (CancelEventsController::
  // sendCancelEventMail, its own button) — not bundled into cancellation
  // itself. See sendCancelEventEmail below for that same action here.

  // Cancelling switches the event's cost source from live equipment/DJ
  // prices to a frozen snapshot (see recalculateProfits) — recalculate now
  // instead of leaving Admin Report's per-row profit stale until the
  // nightly cron.
  dashboardService.recalculateProfits({ eventIds: [eventId] }).catch((e) => {
    console.error("[cancelEvent] recalculateProfits failed", e?.message || e);
  });

  res.json(serializeForJson({ success: true, data: updated }));
});

// Manual "notify client of cancellation" action — mirrors Laravel's
// CancelEventsController::sendCancelEventMail exactly: a deliberate separate
// step from cancelling itself (see cancelEvent above), so an admin can
// cancel without necessarily emailing the client.
const sendCancelEventEmail = catchAsync(async (req, res) => {
  const eventId = Number(req.params?.id || req.body?.event_id || 0);
  if (!eventId) return res.status(400).json({ error: "event_id_required" });

  const eventRow = await prisma.event.findUnique({
    where: { id: eventId },
    include: { users_events_user_idTousers: true },
  });
  if (!eventRow) return res.status(404).json({ error: "event_not_found" });

  const user = eventRow.users_events_user_idTousers || null;
  const template = await prisma.emailContent
    .findFirst({ where: { email_name: "Cancel Event Email" } })
    .catch(() => null);
  const subject = template?.subject || `Event Cancelled - #${eventId}`;
  const raw =
    template?.body ||
    `Your event #${eventId} has been cancelled.${eventRow.refund_amount ? ` Refund: ${eventRow.refund_amount}` : ""}`;
  const company = eventRow.names_id
    ? await prisma.companyName.findUnique({ where: { id: BigInt(eventRow.names_id) } }).catch(() => null)
    : null;
  const cancelLogoUrl = company?.company_logo
    ? await getSignedGetUrl(String(company.company_logo)).catch(() => null)
    : null;
  const bodyHtml = buildUsrLetterEmail({
    name: user?.name || "Client",
    bodyHtml: nl2p(raw),
    company,
    logoUrl: cancelLogoUrl,
  });

  if (user && user.email) {
    await sendEmail({ to: [user.email], subject, html: bodyHtml }).catch(() => {});
  }

  const admins = await prisma.user.findMany({
    // deleted_at: null — deactivated admin accounts (old test inboxes, former
    // staff) kept is_email_send on and were still receiving these emails.
    where: { role_id: BigInt(2), is_email_send: true, deleted_at: null },
  });
  const adminEmails = admins.map((a) => a.email).filter(Boolean);
  if (adminEmails.length) {
    const adminHtml = `<p>Event #${eventId} was cancelled.</p><p>Refund: ${eventRow.refund_amount ?? 0}</p>`;
    await sendEmail({ to: adminEmails, subject: `Event Cancelled - #${eventId}`, html: adminHtml }).catch(() => {});
  }

  res.json(serializeForJson({ success: true }));
});

// Bring a Cancelled event back to Confirmed — mirrors Laravel's
// CancelEventsController::ChangeConfirmEvents (PUT /change-confirmed-events/{event_id}),
// which flips event_status_id back to CONFIRMED, logs an activity entry, and
// dispatches EventBooked (which recreates the Outlook calendar entry via
// CreateEventInOutlookCalendar). We deliberately skip EventBooked's other
// listener, SendCredentialsToClient — that re-emails the client their login
// password, which only makes sense on a genuinely new confirmation, not a
// cancel/reconfirm toggle.
const reconfirmEvent = catchAsync(async (req, res) => {
  const params = req.query || {};
  const body =
    req.validated && req.validated.body ? req.validated.body : req.body || {};
  const eventId = Number(params.id || body.event_id || 0);
  if (!eventId) return res.status(400).json({ error: "event_id_required" });

  const event = await prisma.event.findUnique({ where: { id: eventId } });
  if (!event) return res.status(404).json({ error: "event_not_found" });

  // find CANCELLED status id (same lookup pattern as cancelEvent above)
  let cancelledStatusId = null;
  try {
    const statusRow = await prisma.event_statuses.findFirst({
      where: { status: "CANCELLED" },
    });
    if (statusRow && statusRow.id) cancelledStatusId = statusRow.id;
  } catch (e) {
    // ignore
  }

  if (cancelledStatusId != null && Number(event.event_status_id) !== Number(cancelledStatusId)) {
    return res.status(400).json({ error: "event_not_cancelled" });
  }

  const updated = await prisma.$transaction(async (tx) => {
    await tx.event.update({ where: { id: eventId }, data: { event_status_id: 2 } });

    await eventNoteService
      .createNote(tx, {
        eventId,
        notes: "Event re-confirmed",
        created_by: req.user?.sub || null,
      })
      .catch(() => {});

    await logActivity(tx, {
      log_name: "event reconfirmed",
      description: `Event #${eventId} re-confirmed`,
      subject_type: "Event",
      subject_id: eventId,
      causer_id: req.user?.sub || null,
      properties: { event_id: eventId },
    });

    return await tx.event.findUnique({ where: { id: eventId } });
  });

  // best-effort: recreate the Outlook calendar entry (cancelEvent deleted the
  // old microsoft_events row and its Graph event, so there's nothing stale to
  // reuse here — this mirrors confirmEvent's create-and-persist pattern above).
  try {
    const eventDetail = await prisma.event.findUnique({
      where: { id: eventId },
      include: { users_events_user_idTousers: true, users_events_dj_idTousers: true, venues: true },
    });
    if (eventDetail) {
      const { startIso, endIso } = microsoftGraph.combineEventDateTimes(eventDetail.date, eventDetail.start_time, eventDetail.end_time);
      const eventPackages = await prisma.eventPackage.findMany({
        where: { event_id: eventDetail.id, package_type_id: { in: [BigInt(1), BigInt(2)] } },
        select: { quantity: true, notes: true, equipment: { select: { name: true } } },
      }).catch(() => []);
      const { subject, content, location } = microsoftGraph.buildEventCalendarContent({
        event: eventDetail,
        eventPackages,
      });

      const created = await microsoftGraph
        .createEvent({ subject, content, startIso, endIso, location })
        .catch(() => null);
      if (created && created.id) {
        await prisma.microsoftEvent
          .create({
            data: {
              event_id: BigInt(eventDetail.id),
              microsoft_event_id: String(created.id),
              created_at: new Date(),
              updated_at: new Date(),
            },
          })
          .catch((e) => {
            console.error(
              "[reconfirmEvent] failed to persist microsoft_events row",
              e?.message || e,
            );
          });
        await logActivity(prisma, {
          log_name: "calendar event created",
          description: `Outlook calendar entry created for event #${eventDetail.id}`,
          subject_type: "Event",
          subject_id: eventDetail.id,
          causer_id: req.user?.sub || null,
          properties: { calendar_event_id: created.id },
        });
      }
    }
  } catch (e) {
    console.error("[reconfirmEvent] microsoft graph create failed", e?.message || e);
  }

  // Reconfirming flips the cost source back to live equipment/DJ prices
  // (see recalculateProfits) — recalculate now instead of leaving the
  // profit figure stale until the nightly cron.
  dashboardService.recalculateProfits({ eventIds: [eventId] }).catch((e) => {
    console.error("[reconfirmEvent] recalculateProfits failed", e?.message || e);
  });

  res.json(serializeForJson({ success: true, data: updated }));
});

// const updateEvent = catchAsync(async (req, res) => {
//   // Prefer validated payload from middleware; fall back to raw params/body
//   const payload = req.validated || {
//     params: req.params || {},
//     body: req.body || {},
//   };
//   const params = payload.params || {};
//   const body = payload.body || {};
//   const eventId = Number(params.id || 0);

//   // normalize date: accept Laravel-style 'Y-m-d' or 'DD-MM-YYYY'
//   let dateVal = null;
//   try {
//     if (body.date) {
//       const s = String(body.date).trim();
//       const ymd = /^\d{4}-\d{2}-\d{2}$/;
//       const dmy = /^\d{2}-\d{2}-\d{4}$/;
//       if (ymd.test(s)) {
//         const [y, m, d] = s.split("-").map((n) => Number(n));
//         if (!Number.isNaN(y) && !Number.isNaN(m) && !Number.isNaN(d)) {
//           dateVal = new Date(y, m - 1, d);
//         }
//       } else if (dmy.test(s)) {
//         const [dd, mm, yyyy] = s.split("-").map((n) => Number(n));
//         if (!Number.isNaN(dd) && !Number.isNaN(mm) && !Number.isNaN(yyyy)) {
//           dateVal = new Date(yyyy, mm - 1, dd);
//         }
//       }
//     }
//   } catch (e) {
//     dateVal = null;
//   }

//   // helper: convert date + HH:mm -> UTC Date
//   const parseTimeToUtcDate = (dateOnly, timeStr) => {
//     if (!timeStr) return null;
//     const [hh, mm] = String(timeStr)
//       .split(":")
//       .map((v) => Number(v));
//     if (Number.isNaN(hh) || Number.isNaN(mm)) return null;
//     const base = dateOnly instanceof Date ? dateOnly : new Date();
//     const local = new Date(
//       base.getFullYear(),
//       base.getMonth(),
//       base.getDate(),
//       hh,
//       mm,
//       0,
//     );
//     return new Date(local.toISOString());
//   };

//   const startTimeVal = parseTimeToUtcDate(dateVal, body.start_time);
//   const endTimeVal = parseTimeToUtcDate(dateVal, body.end_time);

//   const allowedEventFields = new Set([
//     "videography",
//     "caterer",
//     "decor",
//     "couple_name",
//     "entrance_song_style",
//     "cake_song_who_feeds",
//     "first_dance",
//     "do",
//     "date",
//     "start_time",
//     "end_time",
//     "venue_id",
//     "access_time",
//     "event_date_contact",
//     "no_of_guests",
//     "deposit_amount",
//     "brief_itinerary",
//     "stag_songs",
//     "hen_songs",
//     "dont",
//     "usr_name",
//     "usr_date",
//     "photo_usb_provided",
//     "guests_upstanding",
//     "refund_amount",
//   ]);

//   const eventUpdateData = {};
//   for (const key of Object.keys(body)) {
//     if (allowedEventFields.has(key)) {
//       // Prisma expects `no_of_guests` as a string in the DB schema.
//       if (key === "no_of_guests") {
//         eventUpdateData[key] = body[key] != null ? String(body[key]) : null;
//       } else {
//         eventUpdateData[key] = body[key];
//       }
//     }
//   }
//   // prevent overwriting created_by from client
//   if ("created_by" in eventUpdateData) delete eventUpdateData.created_by;
//   if (dateVal) eventUpdateData.date = dateVal;
//   if (startTimeVal) eventUpdateData.start_time = startTimeVal;
//   if (endTimeVal) eventUpdateData.end_time = endTimeVal;
//   // ensure access_time stored as provided or null
//   eventUpdateData.access_time = body.access_time
//     ? String(body.access_time)
//     : null;

//   // update user info (first_name, email, phone_number)
//   const userUpdateData = {};
//   if (body.first_name) userUpdateData.name = body.first_name;
//   if (body.email) userUpdateData.email = body.email;
//   if (body.phone_number)
//     userUpdateData.contact_number = String(body.phone_number);

//   let updated;
//   try {
//     updated = await prisma.$transaction(async (tx) => {
//       const ev = await tx.event.findUnique({ where: { id: eventId } });
//       if (!ev) return null;
//       if (Object.keys(userUpdateData).length && ev.user_id) {
//         try {
//           await tx.user.update({
//             where: { id: ev.user_id },
//             data: userUpdateData,
//           });
//         } catch (e) {
//           // Map Prisma unique-constraint to a clear error we can handle
//           if (e && e.code === "P2002") {
//             const err = new Error("email_in_use");
//             err.code = "EMAIL_IN_USE";
//             throw err;
//           }
//           throw e;
//         }
//       }

//       // best-effort: map dj_name to dj_id if provided
//       try {
//         if (body.dj_name) {
//           const djName = String(body.dj_name).trim();
//           let foundDj = await tx.user
//             .findFirst({ where: { name: djName } })
//             .catch(() => null);
//           if (!foundDj) {
//             foundDj = await tx.user
//               .findFirst({ where: { name: { contains: djName } } })
//               .catch(() => null);
//           }
//           if (foundDj && foundDj.id) {
//             eventUpdateData.dj_id = foundDj.id;
//           }
//         }
//       } catch (e) {}

//       const ev2 = await tx.event
//         .update({ where: { id: eventId }, data: eventUpdateData })
//         .catch(() => null);

//       console.log(ev2, "updated event");
//       // add event note
//       try {
//         await eventNoteService
//           .createNote(tx, {
//             eventId,
//             notes: "updated",
//             created_by: req.user?.sub || null,
//           })
//           .catch(() => {});
//       } catch (e) {}

//       return ev2;
//     });
//   } catch (e) {
//     if (e && (e.code === "EMAIL_IN_USE" || e.code === "P2002")) {
//       return res.status(400).json({ error: "email_in_use" });
//     }
//     console.error("[updateEvent] transaction failed", e?.message || e);
//     return res.status(500).json({ error: "update_failed" });
//   }

//   if (!updated) return res.status(404).json({ error: "event_not_found" });

//   // best-effort: if we have a Microsoft calendar mapping, update the external event
//   try {
//     const fresh = await prisma.event.findUnique({
//       where: { id: eventId },
//       include: { users_events_user_idTousers: true, venues: true },
//     });
//     if (fresh) {
//       const ms = await prisma.microsoftEvent
//         .findFirst({ where: { event_id: BigInt(eventId) } })
//         .catch(() => null);
//       if (ms && ms.microsoft_event_id) {
//         const startIso = fresh.start_time
//           ? new Date(fresh.start_time).toISOString()
//           : fresh.date
//             ? new Date(fresh.date).toISOString()
//             : null;
//         const endIso = fresh.end_time
//           ? new Date(fresh.end_time).toISOString()
//           : fresh.date
//             ? new Date(fresh.date).toISOString()
//             : null;
//         const subject = `USRMusic Event #${fresh.id} - ${fresh.users_events_user_idTousers?.name || "Client"}`;
//         const content = fresh.details || "";
//         const location = fresh.venues?.venue || "";
//         await microsoftGraph
//           .updateEvent(ms.microsoft_event_id, {
//             subject,
//             content,
//             startIso,
//             endIso,
//             location,
//           })
//           .catch(() => null);
//       }
//     }
//   } catch (e) {}

//   res.json(serializeForJson({ success: true, data: updated }));
// });

const updateEvent = catchAsync(async (req, res) => {
  const payload = req.validated || {
    params: req.params || {},
    body: req.body || {},
  };
  const params = payload.params || {};
  const body = payload.body || {};
  const eventId = Number(params.id || 0);

  // 1. Normalize Date
  const dateVal = parseDate(body.date);

  // 2. Parse times to UTC

  const startTimeVal = parseTimeToUtcDate(dateVal, body.start_time);
  const endTimeVal = parseTimeToUtcDate(dateVal, body.end_time);

  // 3. Define Allowed Fields & Type Casting
  const allowedEventFields = new Set([
    "videography", "caterer", "decor", "couple_name", "entrance_song_style",
    "cake_song_who_feeds", "first_dance", "do", "dont", "date", "start_time",
    "end_time", "venue_id", "access_time", "event_date_contact", "no_of_guests",
    "deposit_amount", "brief_itinerary", "stag_songs", "hen_songs", "refund_amount"
  ]);

  const eventUpdateData = {};
  
  for (const key of Object.keys(body)) {
    if (allowedEventFields.has(key)) {
      const value = body[key];
      
      // Handle empty values
      if (value === "" || value === undefined || value === null) {
        eventUpdateData[key] = null;
        continue;
      }

      // Explicit Casting for Prisma
      if (key === "no_of_guests") {
        eventUpdateData[key] = String(value);
      } else if (key === "deposit_amount" || key === "refund_amount") {
        // Strip any currency symbol/thousands separators before parsing —
        // an unguarded parseFloat("£1,000") silently returns NaN, which was
        // then written straight to the database and shown as "£NaN" on the
        // contract/invoice ever after.
        const cleaned = parseFloat(String(value).replace(/[^0-9.-]/g, ""));
        if (Number.isFinite(cleaned)) eventUpdateData[key] = cleaned;
      } else if (key === "venue_id") {
        eventUpdateData[key] = parseInt(value, 10);
      } else {
        eventUpdateData[key] = value;
      }
    }
  }

  // Apply parsed dates/times
  if (dateVal) eventUpdateData.date = dateVal;
  if (startTimeVal) eventUpdateData.start_time = startTimeVal;
  if (endTimeVal) eventUpdateData.end_time = endTimeVal;

  // 4. Update User Data
  const userUpdateData = {};
  if (body.first_name) userUpdateData.name = body.first_name;
  if (body.email) userUpdateData.email = body.email;
  if (body.phone_number) userUpdateData.contact_number = String(body.phone_number);

  // --- no transaction: avoids P2028 pool exhaustion (same pattern as confirmEvent) ---
  // Client name included so the update note (and the dashboard's Events
  // Activity feed, which mixes entries from every event together) can say
  // WHO this update was for, not just what changed.
  const ev = await prisma.event.findUnique({
    where: { id: eventId },
    include: { users_events_user_idTousers: { select: { name: true } } },
  });
  if (!ev) return res.status(404).json({ error: "event_not_found" });

  // Update linked User if details changed
  if (Object.keys(userUpdateData).length && ev.user_id) {
    try {
      await prisma.user.update({ where: { id: ev.user_id }, data: userUpdateData });
    } catch (e) {
      if (e.code === "P2002") return res.status(400).json({ error: "email_in_use" });
      console.error("[updateEvent] user update failed", e?.code, e?.message);
      return res.status(500).json({ error: "update_failed", details: e.message });
    }
  }

  // Best-effort DJ mapping (no transaction needed — read-then-write is fine here)
  let foundDj = null;
  if (body.dj_name) {
    const djName = String(body.dj_name).trim();
    foundDj = await prisma.user.findFirst({ where: { name: { contains: djName } } }).catch(() => null);
    if (foundDj) eventUpdateData.dj_id = foundDj.id;
  }

  let updated;
  try {
    updated = await prisma.event.update({ where: { id: eventId }, data: eventUpdateData });
  } catch (e) {
    console.error("[updateEvent] event update failed", e?.code, e?.message);
    return res.status(500).json({ error: "update_failed", details: e.message });
  }

  // Short human-readable summary of what actually changed, so the Notes
  // tab/dashboard activity feed says "Jas Mann — DJ: DJ Jeevan, Date:
  // 15/03/2028" instead of a generic "Event details updated via management
  // portal". Venue is deliberately omitted — it's already shown right below
  // this feed on the dashboard, so repeating it here is just noise.
  const changedParts = [];
  if (foundDj && Number(foundDj.id) !== Number(ev.dj_id ?? -1)) {
    changedParts.push(`DJ: ${foundDj.name}`);
  }
  if ("date" in eventUpdateData) {
    const oldDate = ev.date ? new Date(ev.date).toDateString() : null;
    const newDate = eventUpdateData.date ? new Date(eventUpdateData.date).toDateString() : null;
    if (oldDate !== newDate && eventUpdateData.date) {
      changedParts.push(`Date: ${new Date(eventUpdateData.date).toLocaleDateString("en-GB")}`);
    }
  }
  const OTHER_FIELD_LABELS = {
    start_time: "Start Time",
    end_time: "End Time",
    access_time: "Access Time",
    event_date_contact: "Event Day Contact",
    no_of_guests: "Guests",
    deposit_amount: "Deposit",
    refund_amount: "Refund",
    brief_itinerary: "Itinerary/Playlist",
    stag_songs: "Stag Songs",
    hen_songs: "Hen Songs",
    videography: "Videographer",
    caterer: "Caterer",
    decor: "Decor",
    couple_name: "Couple Name",
    entrance_song_style: "Entrance Song",
    cake_song_who_feeds: "Cake Cutting Song",
    first_dance: "First Dance",
    do: "Do's",
    dont: "Don'ts",
  };
  for (const [key, label] of Object.entries(OTHER_FIELD_LABELS)) {
    if (!(key in eventUpdateData)) continue;
    // start_time/end_time are @db.Time(0) columns — Prisma always reads them
    // back anchored to the epoch date (1970-01-01), while the value we're
    // about to write is anchored to the event's real date. Comparing full
    // ISO strings for these two fields always differs on the date portion
    // even when the time-of-day is unchanged, which was flagging every save
    // as a "Start Time, End Time" change and spamming the activity feed.
    // Compare UTC hours/minutes only for these two.
    let oldVal, newVal;
    if (key === "start_time" || key === "end_time") {
      oldVal = ev[key] instanceof Date ? `${ev[key].getUTCHours()}:${ev[key].getUTCMinutes()}` : (ev[key] ?? null);
      newVal = eventUpdateData[key] instanceof Date
        ? `${eventUpdateData[key].getUTCHours()}:${eventUpdateData[key].getUTCMinutes()}`
        : (eventUpdateData[key] ?? null);
    } else {
      oldVal = ev[key] instanceof Date ? ev[key].toISOString() : (ev[key] ?? null);
      newVal = eventUpdateData[key] instanceof Date ? eventUpdateData[key].toISOString() : (eventUpdateData[key] ?? null);
    }
    if (String(oldVal ?? "") === String(newVal ?? "")) continue;
    if (key === "deposit_amount" || key === "refund_amount") {
      changedParts.push(`${label}: £${Number(newVal || 0).toFixed(2)}`);
    } else if (key === "no_of_guests") {
      changedParts.push(`${label}: ${newVal}`);
    } else {
      changedParts.push(label);
    }
  }
  if (Object.keys(userUpdateData).length) changedParts.push("client details");

  // Skip logging entirely when nothing actually changed (e.g. Save hit with
  // no edits) — otherwise a no-op save still burns one of the dashboard
  // activity feed's ~10 visible slots on a blank "Event details updated".
  if (changedParts.length) {
    const clientName = ev.users_events_user_idTousers?.name;
    const noteText = `${clientName ? `${clientName} — ` : ""}updated event ${changedParts.join(", ")}`;

    // Log the update note (best-effort)
    eventNoteService.createNote(prisma, {
      eventId,
      notes: noteText,
      created_by: req.user?.sub || null,
    }).catch(() => {});
  }

  await logActivity(prisma, {
    log_name: "confirmed event updated",
    description: `Confirmed event #${eventId} details updated`,
    subject_type: "Event",
    subject_id: eventId,
    causer_id: req.user?.sub || null,
    properties: {
      event_id: eventId,
      changed_fields: Object.keys(eventUpdateData),
      dj_id: eventUpdateData.dj_id != null ? Number(eventUpdateData.dj_id) : undefined,
      venue_id: eventUpdateData.venue_id != null ? Number(eventUpdateData.venue_id) : undefined,
      date: eventUpdateData.date ?? undefined,
    },
  });

  // 5. External Sync (Microsoft Graph)
  try {
    const fresh = await prisma.event.findUnique({
      where: { id: eventId },
      include: { users_events_user_idTousers: true, users_events_dj_idTousers: true, venues: true },
    });

    const ms = await prisma.microsoftEvent.findFirst({ where: { event_id: BigInt(eventId) } });

    // Reverted to Laravel parity — Laravel's UpdateEventInOutlookCalendar
    // also only ever updates an existing tracked Graph event and does
    // nothing if there's no microsoft_events row (it doesn't even guard
    // against the null case; it just throws and the exception gets
    // swallowed by its own try/catch). No create-on-missing fallback here.
    if (ms?.microsoft_event_id && fresh) {
      const eventPackages = await prisma.eventPackage.findMany({
        where: { event_id: eventId, package_type_id: { in: [BigInt(1), BigInt(2)] } },
        select: { quantity: true, notes: true, equipment: { select: { name: true } } },
      }).catch(() => []);
      const { subject, content, location } = microsoftGraph.buildEventCalendarContent({ event: fresh, eventPackages });
      const { startIso, endIso } = microsoftGraph.combineEventDateTimes(fresh.date, fresh.start_time, fresh.end_time);
      await microsoftGraph.updateEvent(ms.microsoft_event_id, {
        subject,
        content,
        startIso,
        endIso,
        location,
      }).catch(err => console.error("MS Graph Sync Failed:", err));
    }
  } catch (e) {
    console.error("Post-update sync error:", e);
  }

  // 6. Optional inline signing — admin OR the owning client may submit a
  // signature image alongside the event update. Empty pad => skip silently.
  let signatureWarning = null;
  if (
    typeof body.signature_image === "string" &&
    body.signature_image.startsWith("data:image/")
  ) {
    try {
      const sub = req.user && (req.user.sub || req.user.sub || req.user.email);
      let requesterId = null;
      if (typeof sub === "number" || /^[0-9]+$/.test(String(sub))) requesterId = Number(sub);
      if (!requesterId && req.user?.email) {
        const uu = await prisma.user.findUnique({ where: { email: String(req.user.email) }, select: { id: true } });
        if (uu) requesterId = Number(uu.id);
      }

      const fresh = await prisma.event.findUnique({
        where: { id: eventId },
        select: { user_id: true, contract_signed_at: true },
      });
      if (fresh?.contract_signed_at) {
        return res.status(409).json({ error: "contract_already_signed" });
      }

      const perms = requesterId ? await loadPermissionsForUserId(requesterId) : new Set();
      const roleId = Number(req.user?.role_id || 0);
      const isAdmin = perms.has("manage_all") || perms.has("super_admin") || roleId === 1 || roleId === 2;
      const isOwningClient = requesterId && fresh?.user_id && Number(fresh.user_id) === requesterId;
      if (!isAdmin && !isOwningClient) {
        return res.status(403).json({ error: "cannot_sign_contract" });
      }

      await signContractForEvent({
        eventId,
        signatureDataUri: body.signature_image,
        acting_user_id: requesterId,
        ip: req.ip || req.headers["x-forwarded-for"]?.toString() || null,
        userAgent: req.headers["user-agent"]?.toString().slice(0, 250) || null,
      });
    } catch (e) {
      if (e?.code === "already_signed") {
        return res.status(409).json({ error: "contract_already_signed" });
      }
      console.error("[updateEvent] sign failed", e?.message || e);
      signatureWarning = "signature_save_failed";
    }
  }

  res.json({
    success: true,
    data: serializeForJson(updated),
    ...(signatureWarning ? { warning: signatureWarning } : {}),
  });
});


export default {
  confirmEvent,
  listConfirmEvents,
  listEventsDropdown,
  listCompletedConfirmEvents,
  getConfirmEvent,
  sendEventConfirmationEmail,
  sendInvoice,
  sendQuote,
  sendThankYouEmail,
  downloadInvoice,
  updateEvent,
  refund,
  addPayment,
  updatePayment,
  deletePayment,
  cancelEvent,
  sendCancelEventEmail,
  reconfirmEvent,
};
