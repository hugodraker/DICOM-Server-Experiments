/* billing.js - Revenue Cycle Management (RCM), Claim Scrubbing, EDI 837P/OHIP/ERA 835, Remittance & POS Collections */

let g_billTab = 'CLAIMS';
let g_billFilterTimer = null;

function setBillBanner(msg, isErr = false) {
    const el = document.getElementById('bill-status-bar');
    if (!el) return;
    el.style.display = 'block';
    el.style.background = isErr ? '#fdedec' : '#eafaf1';
    el.style.color = isErr ? '#922b21' : '#1e8449';
    el.style.border = `1px solid ${isErr ? '#e74c3c' : '#2ecc71'}`;
    el.innerText = msg;
}

function moneyFmt(val) {
    const n = Number(val || 0);
    return (n < 0 ? '-$' : '$') + Math.abs(n).toFixed(2);
}

function sqlStr(val, emptyAsNull = false) {
    const s = String(val ?? '').trim();
    if (!s && emptyAsNull) return 'NULL';
    return `'${s.replace(/'/g, "''")}'`;
}

function scheduleBillFilter() {
    clearTimeout(g_billFilterTimer);
    g_billFilterTimer = setTimeout(() => refreshClaimsTable(), 250);
}

async function recalcClaimBalances(claimId) {
    const rows = await execSQL(`
        SELECT
            COALESCE((SELECT SUM(line_gross_total) FROM billing_claim_lines WHERE claim_id = ${claimId}), 0) AS gross,
            COALESCE((SELECT SUM(line_expected_allowed) FROM billing_claim_lines WHERE claim_id = ${claimId}), 0) AS allowed,
            COALESCE((SELECT SUM(amount) FROM billing_remittance_transactions WHERE claim_id = ${claimId} AND tx_type IN ('PAYMENT','PATIENT_POS_PAYMENT')), 0) AS paid,
            COALESCE((SELECT SUM(amount) FROM billing_remittance_transactions WHERE claim_id = ${claimId} AND tx_type IN ('CONTRACTUAL_ADJUSTMENT_CO45','MPPR_REDUCTION_ADJUSTMENT','WRITE_OFF_BAD_DEBT','CHARITY_GRANT_ALLOWANCE')), 0) AS adj,
            COALESCE((SELECT SUM(amount) FROM billing_remittance_transactions WHERE claim_id = ${claimId} AND tx_type IN ('DEDUCTIBLE_TRANSFER_PR1','COINSURANCE_TRANSFER_PR2','COPAY_TRANSFER_PR3')), 0) AS pt_resp,
            COALESCE((SELECT SUM(amount) FROM billing_remittance_transactions WHERE claim_id = ${claimId} AND tx_type = 'PATIENT_POS_PAYMENT'), 0) AS pt_paid
    `);
    if (!Array.isArray(rows) || !rows.length) return;
    const r = rows[0];
    const gross = Number(r.gross || 0);
    const allowed = Number(r.allowed || 0);
    const paid = Number(r.paid || 0);
    const adj = Number(r.adj || 0);
    const ptResp = Number(r.pt_resp || 0);
    const ptPaid = Number(r.pt_paid || 0);
    const ptDue = Math.max(0, ptResp - ptPaid);
    const remBal = Math.max(0, gross - paid - adj);

    await execSQL(`
        UPDATE billing_claim_headers
        SET total_gross_charges = ${gross.toFixed(2)},
            total_expected_allowed = ${allowed.toFixed(2)},
            total_payer_paid = ${paid.toFixed(2)},
            total_contractual_adj = ${adj.toFixed(2)},
            patient_responsibility_due = ${ptDue.toFixed(2)},
            remaining_total_balance = ${remBal.toFixed(2)}
        WHERE claim_id = ${claimId}
    `);
}

async function loadBillingModule(defaultTab = 'CLAIMS') {
    g_billTab = defaultTab;
    document.getElementById('main-content').innerHTML = `
    <div class='header-flex'>
        <h2>Revenue Cycle Management (RCM) &amp; Billing</h2>
        <div style="display:flex; gap:6px; flex-wrap:wrap;">
            <button class="btn" style="background:#27ae60; margin:0;" onclick="newClaimFromOrderUI()">+ New Claim</button>
            <button class="btn" style="background:#2980b9; margin:0;" onclick="newPosReceiptUI()">+ POS Collection</button>
            <button class="btn" style="background:#8e44ad; margin:0;" onclick="editOrderAccidentGrantUI()">WSIB / MVA / Grant</button>
            <button class="btn" style="background:#34495e; margin:0;" onclick="exportEdi837Batch()">Export EDI 837P</button>
            <button class="btn" style="background:#16a085; margin:0;" onclick="exportOhipEdtBatch()">Export OHIP EDT</button>
            <button class="btn" style="background:#e67e22; margin:0;" onclick="openEra835ImportUI()">Import ERA 835</button>
        </div>
    </div>

    <div id="bill-status-bar" style="display:none; margin-top:10px; padding:8px 12px; border-radius:4px; font-size:13px; font-weight:bold;"></div>
    <div id="bill-kpi-bar" style="display:grid; grid-template-columns:repeat(auto-fit, minmax(150px, 1fr)); gap:10px; margin:12px 0;"></div>

    <div style="display:flex; gap:6px; border-bottom:2px solid #3498db; margin-bottom:12px; flex-wrap:wrap;">
        <button id="btab-CLAIMS"   class="btn" style="margin:0; border-radius:4px 4px 0 0;" onclick="switchBillTab('CLAIMS')">Claims &amp; Scrubbing</button>
        <button id="btab-POS"      class="btn" style="margin:0; border-radius:4px 4px 0 0;" onclick="switchBillTab('POS')">Front-Desk POS Receipts</button>
        <button id="btab-FEES"     class="btn" style="margin:0; border-radius:4px 4px 0 0;" onclick="switchBillTab('FEES')">Fee Schedules &amp; Payers</button>
        <button id="btab-BUNDLING" class="btn" style="margin:0; border-radius:4px 4px 0 0;" onclick="switchBillTab('BUNDLING')">NCCI Bundling Rules</button>
    </div>

    <div id="bill-tab-body">Loading...</div>`;

    await refreshBillingKpis();
    switchBillTab(g_billTab);
}

async function refreshBillingKpis() {
    const res = await execSQL(`
        SELECT
            COUNT(*) AS total_claims,
            SUM(CASE WHEN claim_status IN ('DRAFT_UNSCRUBBED','SCRUB_HOLD_ERROR','REJECTED_CLEARINGHOUSE','DENIED_REQUIRES_APPEAL') THEN 1 ELSE 0 END) AS hold_count,
            ROUND(COALESCE(SUM(total_gross_charges), 0), 2) AS gross_total,
            ROUND(COALESCE(SUM(total_payer_paid), 0), 2) AS paid_total,
            ROUND(COALESCE(SUM(remaining_total_balance), 0), 2) AS ar_total,
            ROUND(COALESCE(SUM(patient_responsibility_due), 0), 2) AS pt_due_total,
            ROUND(COALESCE((SELECT SUM(amount_collected) FROM front_desk_pos_collections WHERE is_voided = 0), 0), 2) AS pos_total
        FROM billing_claim_headers
    `);
    const k = (Array.isArray(res) && res[0]) ? res[0] : {};
    const card = (lbl, val, col) => `
        <div style="background:#fff; border-left:4px solid ${col}; border-radius:4px; padding:10px 12px; box-shadow:0 1px 3px rgba(0,0,0,0.08);">
            <div style="font-size:11px; color:#7f8c8d; text-transform:uppercase; font-weight:bold;">${lbl}</div>
            <div style="font-size:19px; font-weight:bold; color:${col}; margin-top:2px;">${val}</div>
        </div>`;

    const el = document.getElementById('bill-kpi-bar');
    if (el) {
        el.innerHTML =
            card('Total Claims', k.total_claims || 0, '#2c3e50') +
            card('Action / Holds', k.hold_count || 0, '#e74c3c') +
            card('Gross Billed', moneyFmt(k.gross_total), '#3498db') +
            card('Payments Posted', moneyFmt(k.paid_total), '#27ae60') +
            card('Total A/R Bal', moneyFmt(k.ar_total), '#e67e22') +
            card('Patient Due', moneyFmt(k.pt_due_total), '#8e44ad') +
            card('POS Collected', moneyFmt(k.pos_total), '#16a085');
    }
}

function switchBillTab(tab) {
    g_billTab = tab;
    ['CLAIMS', 'POS', 'FEES', 'BUNDLING'].forEach(t => {
        const b = document.getElementById(`btab-${t}`);
        if (b) {
            b.style.background = (t === tab) ? '#2c3e50' : '#7f8c8d';
            b.style.fontWeight = (t === tab) ? 'bold' : 'normal';
        }
    });
    if (tab === 'CLAIMS') renderClaimsTab();
    else if (tab === 'POS') renderPosTab();
    else if (tab === 'FEES') renderFeesTab();
    else if (tab === 'BUNDLING') renderBundlingTab();
}

/* =========================================================================
   TAB 1: CLAIMS & SCRUBBING
   ========================================================================= */
function renderClaimsTab() {
    document.getElementById('bill-tab-body').innerHTML = `
    <div style="display:flex; flex-wrap:wrap; gap:10px; align-items:flex-end; background:#fff; padding:12px; border-radius:4px; box-shadow:0 1px 3px rgba(0,0,0,0.1); margin-bottom:12px;">
        <div style="flex:2; min-width:200px;">
            <label style="font-size:12px; font-weight:bold;">Search Claim / Patient / MRN / Accession</label>
            <input type="text" id="bill-flt-q" placeholder="CLM-..., MRN-..., ACC-..., patient name..." oninput="scheduleBillFilter()">
        </div>
        <div style="min-width:190px;">
            <label style="font-size:12px; font-weight:bold;">Claim Status</label>
            <select id="bill-flt-st" onchange="refreshClaimsTable()">
                <option value="ALL">All Statuses</option>
                <option value="DRAFT_UNSCRUBBED">DRAFT_UNSCRUBBED</option>
                <option value="SCRUB_HOLD_ERROR">SCRUB_HOLD_ERROR</option>
                <option value="READY_FOR_EDI_BATCH">READY_FOR_EDI_BATCH</option>
                <option value="SUBMITTED_PRIMARY">SUBMITTED_PRIMARY</option>
                <option value="REJECTED_CLEARINGHOUSE">REJECTED_CLEARINGHOUSE</option>
                <option value="DENIED_REQUIRES_APPEAL">DENIED_REQUIRES_APPEAL</option>
                <option value="PARTIALLY_PAID">PARTIALLY_PAID</option>
                <option value="SECONDARY_BILLING_DUE">SECONDARY_BILLING_DUE</option>
                <option value="PATIENT_STATEMENT_DUE">PATIENT_STATEMENT_DUE</option>
                <option value="PAID_CLOSED_ZERO_BAL">PAID_CLOSED_ZERO_BAL</option>
                <option value="WRITTEN_OFF_CLOSED">WRITTEN_OFF_CLOSED</option>
            </select>
        </div>
        <div style="min-width:140px;">
            <label style="font-size:12px; font-weight:bold;">Balance Filter</label>
            <select id="bill-flt-bal" onchange="refreshClaimsTable()">
                <option value="ALL">All Balances</option>
                <option value="OPEN_AR">Open A/R &gt; $0</option>
                <option value="PT_DUE">Patient Due &gt; $0</option>
            </select>
        </div>
        <button class="btn" style="background:#3498db; margin:0;" onclick="refreshClaimsTable()">Refresh</button>
    </div>
    <div id="claims-table-wrap">Loading claims...</div>`;
    refreshClaimsTable();
}

async function refreshClaimsTable() {
    const q = (document.getElementById('bill-flt-q')?.value || '').trim().replace(/'/g, "''");
    const st = document.getElementById('bill-flt-st')?.value || 'ALL';
    const bal = document.getElementById('bill-flt-bal')?.value || 'ALL';

    const where = [];
    if (st !== 'ALL') where.push(`c.claim_status = '${st}'`);
    if (bal === 'OPEN_AR') where.push(`c.remaining_total_balance > 0.009`);
    if (bal === 'PT_DUE') where.push(`c.patient_responsibility_due > 0.009`);
    if (q) {
        where.push(`(c.claim_control_number LIKE '%${q}%' OR o.accession_number LIKE '%${q}%' OR p.mrn LIKE '%${q}%' OR p.last_name || ', ' || p.first_name LIKE '%${q}%')`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const rows = await execSQL(`
        SELECT c.*, o.accession_number, o.workflow_status AS order_status,
               p.mrn, p.last_name || ', ' || p.first_name AS patient_name,
               bp.payer_code, bp.payer_name,
               COALESCE(ag.claim_classification, 'STANDARD_MEDICAL') AS case_type,
               ag.wsib_or_mva_claim_number
        FROM billing_claim_headers c
        JOIN imaging_orders o ON c.order_id = o.order_id
        JOIN patients p ON c.patient_id = p.patient_id
        JOIN billing_payers bp ON c.primary_payer_id = bp.payer_id
        LEFT JOIN order_billing_accident_grant_info ag ON ag.order_id = o.order_id
        ${whereSql}
        ORDER BY c.created_at DESC, c.claim_id DESC
        LIMIT 200
    `);

    const wrap = document.getElementById('claims-table-wrap');
    if (!wrap) return;
    if (!Array.isArray(rows) || rows.length === 0) {
        wrap.innerHTML = '<div style="background:#fff; padding:16px; border-radius:4px;">No billing claims match the current filter.</div>';
        return;
    }

    const statusCol = {
        DRAFT_UNSCRUBBED: '#7f8c8d', SCRUB_HOLD_ERROR: '#c0392b', READY_FOR_EDI_BATCH: '#2980b9',
        SUBMITTED_PRIMARY: '#16a085', REJECTED_CLEARINGHOUSE: '#e74c3c', DENIED_REQUIRES_APPEAL: '#d35400',
        PARTIALLY_PAID: '#f39c12', SECONDARY_BILLING_DUE: '#8e44ad', PATIENT_STATEMENT_DUE: '#e67e22',
        PAID_CLOSED_ZERO_BAL: '#27ae60', WRITTEN_OFF_CLOSED: '#95a5a6'
    };

    const cell = 'padding:7px 6px; font-size:12px; border-bottom:1px solid #ecf0f1;';
    const th = `${cell} background:#2c3e50; color:#fff; text-align:left;`;

    let html = `<table style="width:100%; border-collapse:collapse; background:#fff; box-shadow:0 1px 3px rgba(0,0,0,0.1);">
        <thead><tr>
            <th style="${th}">Claim # / Service Date</th>
            <th style="${th}">Patient / Accession</th>
            <th style="${th}">Primary Payer / Case</th>
            <th style="${th}">Status</th>
            <th style="${th}; text-align:right;">Gross</th>
            <th style="${th}; text-align:right;">Paid</th>
            <th style="${th}; text-align:right;">Pt Due</th>
            <th style="${th}; text-align:right;">Open A/R</th>
            <th style="${th}">Actions</th>
        </tr></thead><tbody>`;

    for (const r of rows) {
        const sc = statusCol[r.claim_status] || '#34495e';
        const lockBadge = r.is_locked_gl_closed ? `<span style="background:#34495e; color:#fff; padding:1px 5px; border-radius:3px; font-size:10px; margin-left:4px;">GL LOCKED</span>` : '';
        const caseBadge = r.case_type !== 'STANDARD_MEDICAL'
            ? `<div style="font-size:10px; color:#8e44ad; font-weight:bold;">${escAttr(r.case_type)}${r.wsib_or_mva_claim_number ? ' #' + escAttr(r.wsib_or_mva_claim_number) : ''}</div>`
            : '';

        html += `<tr>
            <td style="${cell}"><b>${escAttr(r.claim_control_number)}</b>${lockBadge}<div style="font-size:11px; color:#7f8c8d;">DOS: ${escAttr(r.service_date)}</div></td>
            <td style="${cell}"><b>${escAttr(r.patient_name)}</b> <span style="color:#7f8c8d;">(${escAttr(r.mrn)})</span><div style="font-size:11px; color:#2980b9;">${escAttr(r.accession_number)}</div></td>
            <td style="${cell}"><b>${escAttr(r.payer_code)}</b> - ${escAttr(r.payer_name)}${caseBadge}</td>
            <td style="${cell}">
                <span style="background:${sc}; color:#fff; padding:2px 6px; border-radius:3px; font-size:10px; font-weight:bold;">${escAttr(r.claim_status)}</span>
                ${r.scrub_errors_json ? `<div style="font-size:10px; color:#c0392b; margin-top:3px;">${escAttr(r.scrub_errors_json)}</div>` : ''}
            </td>
            <td style="${cell}; text-align:right;">${moneyFmt(r.total_gross_charges)}</td>
            <td style="${cell}; text-align:right; color:#27ae60;">${moneyFmt(r.total_payer_paid)}</td>
            <td style="${cell}; text-align:right; color:#8e44ad;">${moneyFmt(r.patient_responsibility_due)}</td>
            <td style="${cell}; text-align:right; font-weight:bold;">${moneyFmt(r.remaining_total_balance)}</td>
            <td style="${cell}; white-space:nowrap;">
                <button class="btn" style="background:#2980b9; padding:3px 7px; font-size:11px; margin:0 3px 0 0;" onclick="openClaimDetail(${r.claim_id})">Open / Post</button>
                ${!r.is_locked_gl_closed ? `<button class="btn" style="background:#8e44ad; padding:3px 7px; font-size:11px; margin:0;" onclick="runClaimScrubber(${r.claim_id})">Scrub</button>` : ''}
            </td>
        </tr>`;
    }
    html += '</tbody></table>';
    wrap.innerHTML = html;
}

/* =========================================================================
   CREATE NEW CLAIM FROM IMAGING ORDER (AUTO-PRICES FROM FEE SCHEDULE)
   ========================================================================= */
async function newClaimFromOrderUI() {
    const [orders, payers, rads] = await Promise.all([
        execSQL(`
            SELECT o.order_id, o.accession_number, o.patient_id, o.facility_id, o.exam_code, o.referring_md_id,
                   COALESCE(o.assigned_radiologist_id, 0) AS rad_id,
                   DATE(COALESCE(o.scan_completed_at, o.scheduled_at, o.ordered_at)) AS dos,
                   p.mrn, p.last_name || ', ' || p.first_name AS pat_name,
                   COALESCE(p.primary_payer_id, 0) AS pat_payer,
                   ec.exam_name, ec.default_cpt_or_ohip_code, ec.professional_component_code, ec.technical_component_code, ec.estimated_rvu_units
            FROM imaging_orders o
            JOIN patients p ON o.patient_id = p.patient_id
            JOIN exam_catalog ec ON o.exam_code = ec.exam_code
            WHERE o.workflow_status NOT IN ('CANCELLED','NO_SHOW')
            ORDER BY o.ordered_at DESC LIMIT 150
        `),
        execSQL(`SELECT payer_id, payer_code, payer_name FROM billing_payers WHERE is_active = 1 ORDER BY payer_name`),
        execSQL(`
            SELECT u.user_id, u.first_name, u.last_name
            FROM staff_users u JOIN roles r ON u.role_id = r.role_id
            WHERE u.is_active = 1 AND r.can_sign_final_reports = 1
            ORDER BY u.last_name
        `)
    ]);

    window._billOrderCache = Array.isArray(orders) ? orders : [];
    const ordOpts = window._billOrderCache.map(o =>
        `<option value="${o.order_id}">${escAttr(o.accession_number)} | ${escAttr(o.pat_name)} (${escAttr(o.mrn)}) - ${escAttr(o.exam_name)}</option>`
    ).join('');
    const payerOpts = (Array.isArray(payers) ? payers : []).map(p =>
        `<option value="${p.payer_id}">${escAttr(p.payer_code)} - ${escAttr(p.payer_name)}</option>`
    ).join('');
    const radOpts = `<option value="">-- Select Radiologist --</option>` + (Array.isArray(rads) ? rads : []).map(r =>
        `<option value="${r.user_id}">Dr. ${escAttr(r.first_name)} ${escAttr(r.last_name)}</option>`
    ).join('');

    const defaultCtrl = `CLM-${new Date().toISOString().slice(0,10).replace(/-/g,'')}-${Math.floor(1000 + Math.random() * 9000)}`;

    document.getElementById('bill-tab-body').innerHTML = `
    <div style="background:#fff; padding:18px; max-width:760px; border-radius:4px; box-shadow:0 1px 3px rgba(0,0,0,0.1); font-size:13px;">
        <div class="header-flex" style="margin-bottom:12px;">
            <h3 style="margin:0;">Create Billing Claim from Imaging Order</h3>
            <button class="btn btn-danger" style="margin:0;" onclick="switchBillTab('CLAIMS')">Cancel</button>
        </div>

        <label style="font-size:12px; font-weight:bold;">Imaging Order *</label>
        <select id="nc-order" style="margin-bottom:10px;" onchange="onNewClaimOrderChange()">${ordOpts}</select>

        <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:10px; margin-bottom:10px;">
            <div><label style="font-size:12px; font-weight:bold;">Claim Control # *</label><input type="text" id="nc-ctrl" value="${defaultCtrl}"></div>
            <div><label style="font-size:12px; font-weight:bold;">Service Date (DOS) *</label><input type="date" id="nc-dos"></div>
            <div><label style="font-size:12px; font-weight:bold;">Billing Component Split</label>
                <select id="nc-split">
                    <option value="GLOBAL">GLOBAL (Single Combined Code)</option>
                    <option value="SPLIT_PC_TC">SPLIT_PC_TC (26 Professional + TC Technical)</option>
                    <option value="PC_ONLY">PC_ONLY (Modifier 26 Professional Only)</option>
                    <option value="TC_ONLY">TC_ONLY (Modifier TC Technical Only)</option>
                </select>
            </div>
        </div>

        <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; margin-bottom:10px;">
            <div><label style="font-size:12px; font-weight:bold;">Primary Payer *</label><select id="nc-payer">${payerOpts}</select></div>
            <div><label style="font-size:12px; font-weight:bold;">Rendering Radiologist</label><select id="nc-rad">${radOpts}</select></div>
        </div>

        <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:10px; margin-bottom:14px;">
            <div><label style="font-size:12px; font-weight:bold;">ICD-10 Diagnosis Pointer *</label><input type="text" id="nc-icd" placeholder="e.g. R07.9"></div>
            <div><label style="font-size:12px; font-weight:bold;">Prior Auth #</label><input type="text" id="nc-auth" placeholder="Optional"></div>
            <div><label style="font-size:12px; font-weight:bold;">Place of Service (POS)</label><input type="text" id="nc-pos" value="11"></div>
        </div>

        <button class="btn" style="background:#27ae60;" onclick="submitNewClaim()">Generate Claim &amp; Auto-Price Lines</button>
    </div>`;

    onNewClaimOrderChange();
}

async function onNewClaimOrderChange() {
    const oid = document.getElementById('nc-order')?.value;
    const o = (window._billOrderCache || []).find(x => String(x.order_id) === String(oid));
    if (!o) return;
    if (o.dos) document.getElementById('nc-dos').value = o.dos;
    if (o.pat_payer) document.getElementById('nc-payer').value = o.pat_payer;
    if (o.rad_id) document.getElementById('nc-rad').value = o.rad_id;

    const dx = await execSQL(`SELECT icd10_code FROM order_diagnoses WHERE order_id = ${o.order_id} ORDER BY is_primary_diagnosis DESC, diagnosis_seq ASC LIMIT 1`);
    document.getElementById('nc-icd').value = (Array.isArray(dx) && dx[0]?.icd10_code) ? dx[0].icd10_code : '';
}

async function submitNewClaim() {
    const oid = document.getElementById('nc-order')?.value;
    const o = (window._billOrderCache || []).find(x => String(x.order_id) === String(oid));
    const ctrl = (document.getElementById('nc-ctrl')?.value || '').trim();
    const dos = document.getElementById('nc-dos')?.value || '';
    const split = document.getElementById('nc-split')?.value || 'GLOBAL';
    const payerId = document.getElementById('nc-payer')?.value;
    const radId = document.getElementById('nc-rad')?.value || 'NULL';
    const icd = (document.getElementById('nc-icd')?.value || '').trim();
    const auth = (document.getElementById('nc-auth')?.value || '').trim();
    const pos = (document.getElementById('nc-pos')?.value || '11').trim();

    if (!o || !ctrl || !dos || !payerId) return setBillBanner('Order, Claim Control #, Service Date, and Primary Payer are required.', true);

    const ins = await execSQL(`
        INSERT INTO billing_claim_headers (
            claim_control_number, order_id, patient_id, facility_id, primary_payer_id,
            rendering_radiologist_id, referring_md_id, prior_auth_number, service_date, place_of_service_code
        ) VALUES (
            ${sqlStr(ctrl)}, ${o.order_id}, ${o.patient_id}, ${o.facility_id}, ${payerId},
            ${radId}, ${o.referring_md_id || 'NULL'}, ${sqlStr(auth, true)}, '${dos}', ${sqlStr(pos)}
        )
    `);
    if (ins && ins.error) return setBillBanner(`Error creating claim: ${ins.error}`, true);

    const idRow = await execSQL(`SELECT claim_id FROM billing_claim_headers WHERE claim_control_number = ${sqlStr(ctrl)} LIMIT 1`);
    const claimId = idRow[0]?.claim_id;
    if (!claimId) return setBillBanner('Failed to resolve newly created claim_id.', true);

    const fees = await execSQL(`SELECT * FROM fee_schedule_rates WHERE payer_id = ${payerId} AND exam_code = ${sqlStr(o.exam_code)}`);
    const feeMap = {};
    if (Array.isArray(fees)) fees.forEach(f => { feeMap[f.component_type] = f; });

    const linesToCreate = [];
    const rvu = Number(o.estimated_rvu_units || 1.0);
    if (split === 'SPLIT_PC_TC') {
        const fPc = feeMap['PROFESSIONAL_26'] || feeMap['GLOBAL'];
        const fTc = feeMap['TECHNICAL_TC'] || feeMap['GLOBAL'];
        linesToCreate.push({
            code: o.professional_component_code || o.default_cpt_or_ohip_code,
            comp: 'PROFESSIONAL_26', mod1: '26',
            gross: fPc ? Number(fPc.billed_charge_amount) : 120.00,
            allow: fPc ? Number(fPc.contracted_allowed_amount) : 95.00,
            rvu: rvu
        });
        linesToCreate.push({
            code: o.technical_component_code || o.default_cpt_or_ohip_code,
            comp: 'TECHNICAL_TC', mod1: 'TC',
            gross: fTc ? Number(fTc.billed_charge_amount) : 280.00,
            allow: fTc ? Number(fTc.contracted_allowed_amount) : 210.00,
            rvu: 0
        });
    } else if (split === 'PC_ONLY') {
        const fPc = feeMap['PROFESSIONAL_26'] || feeMap['GLOBAL'];
        linesToCreate.push({
            code: o.professional_component_code || o.default_cpt_or_ohip_code,
            comp: 'PROFESSIONAL_26', mod1: '26',
            gross: fPc ? Number(fPc.billed_charge_amount) : 120.00,
            allow: fPc ? Number(fPc.contracted_allowed_amount) : 95.00,
            rvu: rvu
        });
    } else if (split === 'TC_ONLY') {
        const fTc = feeMap['TECHNICAL_TC'] || feeMap['GLOBAL'];
        linesToCreate.push({
            code: o.technical_component_code || o.default_cpt_or_ohip_code,
            comp: 'TECHNICAL_TC', mod1: 'TC',
            gross: fTc ? Number(fTc.billed_charge_amount) : 280.00,
            allow: fTc ? Number(fTc.contracted_allowed_amount) : 210.00,
            rvu: 0
        });
    } else {
        const fGl = feeMap['GLOBAL'];
        linesToCreate.push({
            code: o.default_cpt_or_ohip_code,
            comp: 'GLOBAL', mod1: '',
            gross: fGl ? Number(fGl.billed_charge_amount) : 350.00,
            allow: fGl ? Number(fGl.contracted_allowed_amount) : 275.00,
            rvu: rvu
        });
    }

    for (let i = 0; i < linesToCreate.length; i++) {
        const ln = linesToCreate[i];
        await execSQL(`
            INSERT INTO billing_claim_lines (
                claim_id, line_number, exam_code, billing_code, component_type, modifier_1,
                icd10_pointer, units_quantity, unit_gross_charge, line_gross_total, line_expected_allowed, work_rvu_earned
            ) VALUES (
                ${claimId}, ${i + 1}, ${sqlStr(o.exam_code)}, ${sqlStr(ln.code)}, '${ln.comp}', ${sqlStr(ln.mod1, true)},
                ${sqlStr(icd || 'R69')}, 1.0, ${ln.gross.toFixed(2)}, ${ln.gross.toFixed(2)}, ${ln.allow.toFixed(2)}, ${ln.rvu.toFixed(2)}
            )
        `);
    }

    await recalcClaimBalances(claimId);
    await refreshBillingKpis();
    setBillBanner(`Created claim ${ctrl} with ${linesToCreate.length} priced charge line(s).`);
    openClaimDetail(claimId);
}

/* =========================================================================
   AUTOMATED CLAIM SCRUBBER (NCCI BUNDLING, MISSING ICD-10, UNSIGNED REPORT, PRIOR AUTH)
   ========================================================================= */
async function runClaimScrubber(claimId, stayOnDetail = false) {
    const [hdrRes, linesRes] = await Promise.all([
        execSQL(`
            SELECT c.*, o.workflow_status AS order_status,
                   (SELECT COUNT(*) FROM radiology_reports r WHERE r.order_id = c.order_id AND r.report_status IN ('FINAL','ADDENDUM','CORRECTED')) AS signed_reports,
                   (SELECT COUNT(*) FROM order_diagnoses d WHERE d.order_id = c.order_id) AS dx_count
            FROM billing_claim_headers c
            JOIN imaging_orders o ON c.order_id = o.order_id
            WHERE c.claim_id = ${claimId}
        `),
        execSQL(`SELECT * FROM billing_claim_lines WHERE claim_id = ${claimId} ORDER BY line_number ASC`)
    ]);

    if (!Array.isArray(hdrRes) || !hdrRes.length) return;
    const h = hdrRes[0];
    const lines = Array.isArray(linesRes) ? linesRes : [];
    const errors = [];

    if (!lines.length) errors.push('No CPT/OHIP charge lines attached to claim.');
    if (!h.rendering_radiologist_id) errors.push('Missing rendering radiologist NPI/billing provider.');
    if (Number(h.signed_reports || 0) === 0) errors.push('No FINAL signed radiology report on file (cannot bill before signature).');

    for (const ln of lines) {
        if (!ln.icd10_pointer || !String(ln.icd10_pointer).trim()) {
            errors.push(`Line ${ln.line_number} (${ln.billing_code}): Missing ICD-10 medical necessity diagnosis pointer.`);
        }
        const feeAuth = await execSQL(`
            SELECT requires_prior_auth FROM fee_schedule_rates
            WHERE payer_id = ${h.primary_payer_id} AND exam_code = ${sqlStr(ln.exam_code)} AND requires_prior_auth = 1 LIMIT 1
        `);
        if (Array.isArray(feeAuth) && feeAuth.length && !h.prior_auth_number) {
            errors.push(`Line ${ln.line_number} (${ln.exam_code}): Payer requires Prior Authorization #.`);
        }
    }

    if (lines.length >= 2) {
        const rules = await execSQL(`SELECT * FROM coding_bundling_rules WHERE is_active = 1`);
        if (Array.isArray(rules)) {
            for (const r of rules) {
                const l1 = lines.find(x => x.billing_code === r.primary_code);
                const l2 = lines.find(x => x.billing_code === r.secondary_code);
                if (l1 && l2) {
                    const hasBypassMod = ['59', 'XE', 'XS', 'XP', 'XU'].includes(l2.modifier_1) || ['59', 'XE', 'XS', 'XP', 'XU'].includes(l2.modifier_2);
                    if (r.rule_type === 'MUTUALLY_EXCLUSIVE_NEVER_BILL_TOGETHER') {
                        errors.push(`NCCI Edit: ${r.primary_code} + ${r.secondary_code} are mutually exclusive (${r.clinical_rationale}).`);
                    } else if (r.rule_type === 'NCCI_COLUMN1_COLUMN2_BUNDLED' && !hasBypassMod) {
                        errors.push(`NCCI Bundled: ${r.secondary_code} bundles into ${r.primary_code} unless Modifier 59/XU applies (${r.clinical_rationale}).`);
                    }
                }
            }
        }
    }

    if (errors.length) {
        const errText = errors.join(' | ');
        await execSQL(`
            UPDATE billing_claim_headers
            SET claim_status = 'SCRUB_HOLD_ERROR', scrub_errors_json = ${sqlStr(errText)}
            WHERE claim_id = ${claimId}
        `);
        setBillBanner(`Scrub failed (${errors.length} error(s)): ${errText}`, true);
    } else {
        await execSQL(`
            UPDATE billing_claim_headers
            SET claim_status = 'READY_FOR_EDI_BATCH', scrub_errors_json = NULL
            WHERE claim_id = ${claimId}
        `);
        setBillBanner(`Claim ${h.claim_control_number} passed all NCCI & medical necessity edits -> READY_FOR_EDI_BATCH.`);
    }

    await refreshBillingKpis();
    if (stayOnDetail) openClaimDetail(claimId);
    else refreshClaimsTable();
}

/* =========================================================================
   CLAIM DETAIL: CHARGE LINES, REMITTANCE POSTING, & GL CLOSE LOCK
   ========================================================================= */
async function openClaimDetail(claimId) {
    const [hdrRes, linesRes, txRes, staffRes] = await Promise.all([
        execSQL(`
            SELECT c.*, o.accession_number, p.mrn, p.last_name || ', ' || p.first_name AS patient_name,
                   bp.payer_code, bp.payer_name
            FROM billing_claim_headers c
            JOIN imaging_orders o ON c.order_id = o.order_id
            JOIN patients p ON c.patient_id = p.patient_id
            JOIN billing_payers bp ON c.primary_payer_id = bp.payer_id
            WHERE c.claim_id = ${claimId}
        `),
        execSQL(`SELECT * FROM billing_claim_lines WHERE claim_id = ${claimId} ORDER BY line_number ASC`),
        execSQL(`
            SELECT t.*, COALESCE(u.first_name || ' ' || u.last_name, 'System') AS posted_by
            FROM billing_remittance_transactions t
            LEFT JOIN staff_users u ON t.posted_by_user_id = u.user_id
            WHERE t.claim_id = ${claimId}
            ORDER BY t.posted_at DESC, t.remit_tx_id DESC
        `),
        execSQL(`SELECT user_id, first_name, last_name FROM staff_users WHERE is_active = 1 ORDER BY last_name`)
    ]);

    if (!Array.isArray(hdrRes) || !hdrRes.length) return;
    const h = hdrRes[0];
    const lines = Array.isArray(linesRes) ? linesRes : [];
    const txs = Array.isArray(txRes) ? txRes : [];
    const locked = Number(h.is_locked_gl_closed) === 1;
    const staffOpts = (Array.isArray(staffRes) ? staffRes : []).map(u => `<option value="${u.user_id}">${escAttr(u.last_name)}, ${escAttr(u.first_name)}</option>`).join('');

    const cell = 'padding:6px 5px; font-size:12px; border-bottom:1px solid #ecf0f1;';
    const th = `${cell} background:#34495e; color:#fff; text-align:left;`;

    const linesHtml = lines.map(l => `
        <tr>
            <td style="${cell}">${l.line_number}</td>
            <td style="${cell}"><b>${escAttr(l.billing_code)}</b> <span style="color:#7f8c8d;">(${l.component_type})</span></td>
            <td style="${cell}">${escAttr([l.modifier_1, l.modifier_2].filter(Boolean).join(', ') || '-')}</td>
            <td style="${cell}">${escAttr(l.icd10_pointer)}</td>
            <td style="${cell}">${l.units_quantity}</td>
            <td style="${cell}">${moneyFmt(l.line_gross_total)}</td>
            <td style="${cell}">${moneyFmt(l.line_expected_allowed)}</td>
            <td style="${cell}">${l.work_rvu_earned}</td>
            <td style="${cell}">${!locked ? `<button class="btn btn-danger" style="padding:2px 6px; font-size:10px; margin:0;" onclick="deleteClaimLine(${claimId}, ${l.claim_line_id})">Del</button>` : '-'}</td>
        </tr>`).join('');

    const txHtml = txs.length ? txs.map(t => `
        <tr>
            <td style="${cell}">${escAttr(t.posted_at)}</td>
            <td style="${cell}">${escAttr(t.tx_source)}</td>
            <td style="${cell}"><b>${escAttr(t.tx_type)}</b></td>
            <td style="${cell}; font-weight:bold;">${moneyFmt(t.amount)}</td>
            <td style="${cell}">${escAttr(t.carc_reason_code || '-')}</td>
            <td style="${cell}">${escAttr(t.check_or_eft_trace_number || '-')}</td>
            <td style="${cell}">${escAttr(t.posted_by)}</td>
        </tr>`).join('') : `<tr><td colspan="7" style="${cell} color:#7f8c8d;">No payments or adjustments posted yet.</td></tr>`;

    document.getElementById('bill-tab-body').innerHTML = `
    <div style="background:#fff; padding:16px; border-radius:4px; box-shadow:0 1px 3px rgba(0,0,0,0.1); font-size:13px;">
        <div class="header-flex" style="margin-bottom:10px;">
            <div>
                <h3 style="margin:0;">Claim ${escAttr(h.claim_control_number)} &mdash; ${escAttr(h.patient_name)} (${escAttr(h.mrn)})</h3>
                <div style="font-size:12px; color:#555;">Accession: <b>${escAttr(h.accession_number)}</b> | Payer: <b>${escAttr(h.payer_code)}</b> | Status: <b>${escAttr(h.claim_status)}</b></div>
            </div>
            <div style="display:flex; gap:6px; flex-wrap:wrap;">
                ${!locked ? `<button class="btn" style="background:#8e44ad; margin:0;" onclick="runClaimScrubber(${claimId}, true)">Run NCCI Scrub</button>` : ''}
                ${!locked ? `<button class="btn" style="background:#2c3e50; margin:0;" onclick="glCloseClaim(${claimId})">GL Close &amp; Lock</button>` : `<span style="background:#2c3e50; color:#fff; padding:6px 10px; border-radius:4px; font-weight:bold;">GL CLOSED &amp; IMMUTABLE</span>`}
                <button class="btn" style="background:#7f8c8d; margin:0;" onclick="switchBillTab('CLAIMS')">&larr; Back to Claims</button>
            </div>
        </div>

        ${h.scrub_errors_json ? `<div style="background:#fdedec; border:1px solid #e74c3c; color:#922b21; padding:8px 10px; border-radius:4px; margin-bottom:10px; font-size:12px;"><b>Scrub Hold Errors:</b> ${escAttr(h.scrub_errors_json)}</div>` : ''}

        <div style="display:grid; grid-template-columns:repeat(5, 1fr); gap:8px; background:#f8f9fa; padding:10px; border-radius:4px; margin-bottom:14px; text-align:center;">
            <div><div style="font-size:11px;color:#7f8c8d;">Gross Charges</div><b>${moneyFmt(h.total_gross_charges)}</b></div>
            <div><div style="font-size:11px;color:#7f8c8d;">Expected Allowed</div><b>${moneyFmt(h.total_expected_allowed)}</b></div>
            <div><div style="font-size:11px;color:#7f8c8d;">Total Paid</div><b style="color:#27ae60;">${moneyFmt(h.total_payer_paid)}</b></div>
            <div><div style="font-size:11px;color:#7f8c8d;">Contractual Adj</div><b>${moneyFmt(h.total_contractual_adj)}</b></div>
            <div><div style="font-size:11px;color:#7f8c8d;">Open Balance / Pt Due</div><b style="color:#c0392b;">${moneyFmt(h.remaining_total_balance)} / ${moneyFmt(h.patient_responsibility_due)}</b></div>
        </div>

        <h4 style="margin:0 0 6px 0;">CPT / OHIP Charge Lines</h4>
        <table style="width:100%; border-collapse:collapse; margin-bottom:10px;">
            <thead><tr>
                <th style="${th}">#</th><th style="${th}">Code</th><th style="${th}">Modifiers</th><th style="${th}">ICD-10</th>
                <th style="${th}">Units</th><th style="${th}">Gross</th><th style="${th}">Allowed</th><th style="${th}">wRVU</th><th style="${th}">Act</th>
            </tr></thead>
            <tbody>${linesHtml}</tbody>
        </table>

        ${!locked ? `
        <div style="display:flex; flex-wrap:wrap; gap:6px; align-items:flex-end; background:#f8f9fa; padding:8px; border-radius:4px; margin-bottom:16px;">
            <div><label style="font-size:11px;">CPT/OHIP *</label><input type="text" id="al-code" style="width:95px;" placeholder="71046"></div>
            <div><label style="font-size:11px;">Component</label><select id="al-comp" style="width:135px;"><option value="GLOBAL">GLOBAL</option><option value="PROFESSIONAL_26">PROFESSIONAL_26</option><option value="TECHNICAL_TC">TECHNICAL_TC</option></select></div>
            <div><label style="font-size:11px;">Mod 1</label><input type="text" id="al-m1" style="width:55px;" placeholder="59"></div>
            <div><label style="font-size:11px;">ICD-10 *</label><input type="text" id="al-icd" style="width:80px;" placeholder="R07.9"></div>
            <div><label style="font-size:11px;">Gross $</label><input type="number" step="0.01" id="al-gross" style="width:85px;" value="150.00"></div>
            <div><label style="font-size:11px;">Allowed $</label><input type="number" step="0.01" id="al-allow" style="width:85px;" value="110.00"></div>
            <div><label style="font-size:11px;">wRVU</label><input type="number" step="0.01" id="al-rvu" style="width:65px;" value="0.50"></div>
            <button class="btn" style="background:#27ae60; margin:0;" onclick="addClaimLine(${claimId}, '${escAttr(lines[0]?.exam_code || '')}')">+ Add Line</button>
        </div>` : ''}

        <h4 style="margin:0 0 6px 0;">Remittance, Payments &amp; Adjustments Ledger</h4>
        <table style="width:100%; border-collapse:collapse; margin-bottom:10px;">
            <thead><tr>
                <th style="${th}">Posted At</th><th style="${th}">Source</th><th style="${th}">Transaction Type</th>
                <th style="${th}">Amount</th><th style="${th}">CARC/RARC</th><th style="${th}">Trace / Check #</th><th style="${th}">Posted By</th>
            </tr></thead>
            <tbody>${txHtml}</tbody>
        </table>

        ${!locked ? `
        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(140px, 1fr)); gap:8px; align-items:flex-end; background:#eef6fc; padding:10px; border-radius:4px;">
            <div><label style="font-size:11px;font-weight:bold;">Source</label>
                <select id="tx-src">
                    <option value="PRIMARY_PAYER_ERA_835">PRIMARY_PAYER_ERA_835</option>
                    <option value="OHIP_REMITTANCE_ADVICE">OHIP_REMITTANCE_ADVICE</option>
                    <option value="PATIENT_PORTAL_CARD">PATIENT_PORTAL_CARD</option>
                    <option value="FRONT_DESK_POS">FRONT_DESK_POS</option>
                    <option value="INTERNAL_BILLING_ADJUSTMENT">INTERNAL_BILLING_ADJUSTMENT</option>
                </select>
            </div>
            <div><label style="font-size:11px;font-weight:bold;">Transaction Type</label>
                <select id="tx-type">
                    <option value="PAYMENT">PAYMENT</option>
                    <option value="CONTRACTUAL_ADJUSTMENT_CO45">CONTRACTUAL_ADJUSTMENT_CO45</option>
                    <option value="DEDUCTIBLE_TRANSFER_PR1">DEDUCTIBLE_TRANSFER_PR1</option>
                    <option value="COINSURANCE_TRANSFER_PR2">COINSURANCE_TRANSFER_PR2</option>
                    <option value="COPAY_TRANSFER_PR3">COPAY_TRANSFER_PR3</option>
                    <option value="PATIENT_POS_PAYMENT">PATIENT_POS_PAYMENT</option>
                    <option value="WRITE_OFF_BAD_DEBT">WRITE_OFF_BAD_DEBT</option>
                    <option value="CHARITY_GRANT_ALLOWANCE">CHARITY_GRANT_ALLOWANCE</option>
                    <option value="DENIAL_NON_COVERED">DENIAL_NON_COVERED</option>
                </select>
            </div>
            <div><label style="font-size:11px;font-weight:bold;">Amount ($) *</label><input type="number" step="0.01" id="tx-amt" placeholder="0.00"></div>
            <div><label style="font-size:11px;font-weight:bold;">CARC/RARC</label><input type="text" id="tx-carc" placeholder="e.g. CO-45"></div>
            <div><label style="font-size:11px;font-weight:bold;">EFT / Check #</label><input type="text" id="tx-trace" placeholder="Trace #"></div>
            <div><label style="font-size:11px;font-weight:bold;">Posted By</label><select id="tx-user">${staffOpts}</select></div>
            <button class="btn" style="background:#2980b9; margin:0;" onclick="postRemittanceTx(${claimId})">Post Transaction</button>
        </div>` : ''}
    </div>`;
}

async function addClaimLine(claimId, defaultExamCode) {
    const code = (document.getElementById('al-code')?.value || '').trim();
    const comp = document.getElementById('al-comp')?.value || 'GLOBAL';
    const m1 = (document.getElementById('al-m1')?.value || '').trim();
    const icd = (document.getElementById('al-icd')?.value || '').trim();
    const gross = Number(document.getElementById('al-gross')?.value || 0);
    const allow = Number(document.getElementById('al-allow')?.value || 0);
    const rvu = Number(document.getElementById('al-rvu')?.value || 0);
    if (!code || !icd) return setBillBanner('CPT/OHIP code and ICD-10 pointer are required.', true);

    const nextLn = await execSQL(`SELECT COALESCE(MAX(line_number), 0) + 1 AS n FROM billing_claim_lines WHERE claim_id = ${claimId}`);
    const lnNum = nextLn[0]?.n || 1;
    const exCode = defaultExamCode || 'XR_CHEST_2V';

    const res = await execSQL(`
        INSERT INTO billing_claim_lines (
            claim_id, line_number, exam_code, billing_code, component_type, modifier_1,
            icd10_pointer, units_quantity, unit_gross_charge, line_gross_total, line_expected_allowed, work_rvu_earned
        ) VALUES (
            ${claimId}, ${lnNum}, ${sqlStr(exCode)}, ${sqlStr(code)}, '${comp}', ${sqlStr(m1, true)},
            ${sqlStr(icd)}, 1.0, ${gross.toFixed(2)}, ${gross.toFixed(2)}, ${allow.toFixed(2)}, ${rvu.toFixed(2)}
        )
    `);
    if (res && res.error) return setBillBanner(res.error, true);

    await recalcClaimBalances(claimId);
    await refreshBillingKpis();
    openClaimDetail(claimId);
}

async function deleteClaimLine(claimId, lineId) {
    await execSQL(`DELETE FROM billing_claim_lines WHERE claim_line_id = ${lineId}`);
    await recalcClaimBalances(claimId);
    await refreshBillingKpis();
    openClaimDetail(claimId);
}

async function postRemittanceTx(claimId) {
    const src = document.getElementById('tx-src')?.value;
    const type = document.getElementById('tx-type')?.value;
    const amt = Number(document.getElementById('tx-amt')?.value || 0);
    const carc = (document.getElementById('tx-carc')?.value || '').trim();
    const trace = (document.getElementById('tx-trace')?.value || '').trim();
    const uid = document.getElementById('tx-user')?.value || 'NULL';

    if (!amt || isNaN(amt)) return setBillBanner('Enter a valid non-zero dollar amount.', true);

    const res = await execSQL(`
        INSERT INTO billing_remittance_transactions (
            claim_id, tx_source, tx_type, amount, carc_reason_code, check_or_eft_trace_number, posted_by_user_id
        ) VALUES (
            ${claimId}, '${src}', '${type}', ${amt.toFixed(2)}, ${sqlStr(carc, true)}, ${sqlStr(trace, true)}, ${uid}
        )
    `);
    if (res && res.error) return setBillBanner(res.error, true);

    await recalcClaimBalances(claimId);

    if (type === 'DENIAL_NON_COVERED') {
        await execSQL(`UPDATE billing_claim_headers SET claim_status = 'DENIED_REQUIRES_APPEAL' WHERE claim_id = ${claimId} AND is_locked_gl_closed = 0`);
    } else {
        await execSQL(`
            UPDATE billing_claim_headers
            SET claim_status = CASE
                WHEN remaining_total_balance <= 0.009 THEN 'PAID_CLOSED_ZERO_BAL'
                WHEN patient_responsibility_due > 0.009 THEN 'PATIENT_STATEMENT_DUE'
                WHEN total_payer_paid > 0.009 THEN 'PARTIALLY_PAID'
                ELSE claim_status END
            WHERE claim_id = ${claimId} AND is_locked_gl_closed = 0
        `);
    }

    await refreshBillingKpis();
    setBillBanner(`Posted ${type} for ${moneyFmt(amt)}.`);
    openClaimDetail(claimId);
}

async function glCloseClaim(claimId) {
    if (!confirm('Lock this claim for General Ledger period close? Once locked, database triggers block all edits and new postings.')) return;
    await execSQL(`
        UPDATE billing_claim_headers
        SET is_locked_gl_closed = 1, closed_at = COALESCE(closed_at, datetime('now'))
        WHERE claim_id = ${claimId}
    `);
    setBillBanner('Claim locked for GL period close.');
    openClaimDetail(claimId);
}

/* =========================================================================
   EDI 837P, OHIP EDT & ERA 835 BATCH PROCESSING
   ========================================================================= */
async function exportEdi837Batch() {
    const claims = await execSQL(`
        SELECT c.*, p.mrn, p.first_name, p.last_name, p.dob, p.biological_sex,
               COALESCE(p.health_card_or_ssn, p.insurance_policy_number, p.mrn) AS member_id,
               bp.payer_code, bp.payer_name, COALESCE(bp.edi_receiver_id, bp.payer_code) AS edi_id,
               f.facility_name, f.facility_code,
               COALESCE(rad.npi_or_license, '1000000000') AS rad_npi,
               COALESCE(rad.last_name, 'RADIOLOGIST') AS rad_ln, COALESCE(rad.first_name, 'ONCALL') AS rad_fn
        FROM billing_claim_headers c
        JOIN patients p ON c.patient_id = p.patient_id
        JOIN billing_payers bp ON c.primary_payer_id = bp.payer_id
        JOIN facilities f ON c.facility_id = f.facility_id
        LEFT JOIN staff_users rad ON c.rendering_radiologist_id = rad.user_id
        WHERE c.claim_status = 'READY_FOR_EDI_BATCH' AND c.is_locked_gl_closed = 0
        ORDER BY c.claim_id ASC
    `);
    if (!Array.isArray(claims) || !claims.length) {
        return setBillBanner('No READY_FOR_EDI_BATCH claims to export. Run NCCI Scrub on claims first.', true);
    }

    const now = new Date();
    const pad = (n, w = 2) => String(n).padStart(w, '0');
    const ymd = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
    const ymd6 = ymd.slice(2);
    const hm = `${pad(now.getHours())}${pad(now.getMinutes())}`;
    const ctrl = pad(Date.now() % 999999999, 9);

    const segs = [
        `ISA*00*          *00*          *ZZ*${(claims[0].facility_code || 'RISFAC').padEnd(15,' ')}*ZZ*${String(claims[0].edi_id).padEnd(15,' ')}*${ymd6}*${hm}*^*00501*${ctrl}*0*P*:`,
        `GS*HC*${claims[0].facility_code || 'RISFAC'}*${claims[0].edi_id}*${ymd}*${hm}*1*X*005010X222A1`,
        `ST*837*0001*005010X222A1`,
        `BHT*0019*00*${ctrl}*${ymd}*${hm}*CH`
    ];

    let hl = 1;
    for (const c of claims) {
        const lines = await execSQL(`SELECT * FROM billing_claim_lines WHERE claim_id = ${c.claim_id} ORDER BY line_number ASC`);
        if (!Array.isArray(lines) || !lines.length) continue;

        const provHl = hl++;
        segs.push(`HL*${provHl}**20*1`);
        segs.push(`NM1*85*2*${c.facility_name}*****XX*${c.rad_npi}`);

        const subHl = hl++;
        segs.push(`HL*${subHl}*${provHl}*22*0`);
        segs.push(`SBR*P*18*******CI`);
        segs.push(`NM1*IL*1*${c.last_name}*${c.first_name}****MI*${c.member_id}`);
        segs.push(`DMG*D8*${String(c.dob || '').replace(/-/g,'')}*${c.biological_sex || 'U'}`);
        segs.push(`NM1*PR*2*${c.payer_name}*****PI*${c.edi_id}`);

        const primaryIcd = (lines[0].icd10_pointer || 'R69').replace(/\./g, '');
        segs.push(`CLM*${c.claim_control_number}*${Number(c.total_gross_charges || 0).toFixed(2)}***11:B:1*Y*A*Y*I`);
        if (c.prior_auth_number) segs.push(`REF*G1*${c.prior_auth_number}`);
        segs.push(`HI*ABK:${primaryIcd}`);

        const svcDate = String(c.service_date || '').replace(/-/g, '');
        lines.forEach((l, idx) => {
            const mods = [l.modifier_1, l.modifier_2].filter(Boolean).join(':');
            segs.push(`LX*${idx + 1}`);
            segs.push(`SV1*HC:${l.billing_code}${mods ? ':' + mods : ''}*${Number(l.line_gross_total || 0).toFixed(2)}*UN*${l.units_quantity}***1`);
            segs.push(`DTP*472*D8*${svcDate}`);
        });

        await execSQL(`UPDATE billing_claim_headers SET claim_status='SUBMITTED_PRIMARY', submitted_at=datetime('now') WHERE claim_id=${c.claim_id}`);
    }

    segs.push(`SE*${segs.length - 1}*0001`);
    segs.push(`GE*1*1`);
    segs.push(`IEA*1*${ctrl}`);

    const blob = new Blob([segs.join('~\r\n') + '~\r\n'], { type: 'text/plain' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `EDI_837P_${ymd}_${hm}.edi`;
    a.click();

    await refreshBillingKpis();
    refreshClaimsTable();
    setBillBanner(`Exported X12 837P batch (${claims.length} claim(s)) and marked SUBMITTED_PRIMARY.`);
}

async function exportOhipEdtBatch() {
    const claims = await execSQL(`
        SELECT c.*, p.health_card_or_ssn, p.dob, p.biological_sex, p.last_name, p.first_name,
               COALESCE(rad.npi_or_license, '000000') AS provider_num,
               COALESCE(ref.npi_or_license, '000000') AS ref_num
        FROM billing_claim_headers c
        JOIN patients p ON c.patient_id = p.patient_id
        JOIN billing_payers bp ON c.primary_payer_id = bp.payer_id
        LEFT JOIN staff_users rad ON c.rendering_radiologist_id = rad.user_id
        LEFT JOIN staff_users ref ON c.referring_md_id = ref.user_id
        WHERE c.claim_status = 'READY_FOR_EDI_BATCH'
          AND bp.payer_type = 'GOVERNMENT_PROVINCIAL'
          AND c.is_locked_gl_closed = 0
        ORDER BY c.claim_id ASC
    `);
    if (!Array.isArray(claims) || !claims.length) {
        return setBillBanner('No READY_FOR_EDI_BATCH GOVERNMENT_PROVINCIAL (OHIP) claims found.', true);
    }

    const padR = (s, n) => String(s || '').substring(0, n).padEnd(n, ' ');
    const padL = (s, n, ch = '0') => String(s || '').replace(/\D/g, '').substring(0, n).padStart(n, ch);
    const now = new Date();
    const ymd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
    const seq = String(Date.now()).slice(-4);

    const out = [`HEBV03D${ymd}${seq}0000${padL(claims[0].provider_num, 6)}0000`];
    let hCount = 0, rCount = 0;

    for (const c of claims) {
        const lines = await execSQL(`SELECT * FROM billing_claim_lines WHERE claim_id = ${c.claim_id} ORDER BY line_number ASC`);
        if (!Array.isArray(lines) || !lines.length) continue;

        const hn = padL(c.health_card_or_ssn, 10);
        const dob = String(c.dob || '').replace(/-/g, '').substring(0, 8);
        out.push(`HEH${hn}  ${dob}${padR(c.claim_control_number, 8)}HCP  ${padL(c.ref_num, 6)}    `);
        hCount++;

        const svcDate = String(c.service_date || '').replace(/-/g, '').substring(0, 8);
        lines.forEach(l => {
            const feeCents = padL(Math.round(Number(l.line_expected_allowed || l.line_gross_total || 0) * 100), 6);
            const units = padL(Math.round(Number(l.units_quantity || 1)), 2);
            const diag = padL(l.icd10_pointer, 3);
            out.push(`HET${padR(l.billing_code, 5)}  ${feeCents}${units}${svcDate}${diag}`);
            rCount++;
        });

        await execSQL(`UPDATE billing_claim_headers SET claim_status='SUBMITTED_PRIMARY', submitted_at=datetime('now') WHERE claim_id=${c.claim_id}`);
    }

    out.push(`HEE${padL(hCount, 4)}${padL(rCount, 5)}`);

    const blob = new Blob([out.join('\r\n') + '\r\n'], { type: 'text/plain' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `OHIP_EDT_${ymd}_${seq}.txt`;
    a.click();

    await refreshBillingKpis();
    refreshClaimsTable();
    setBillBanner(`Exported OHIP EDT batch (${hCount} claims, ${rCount} fee items) and marked SUBMITTED_PRIMARY.`);
}

function openEra835ImportUI() {
    document.getElementById('bill-tab-body').innerHTML = `
    <div style="background:#fff; padding:18px; max-width:760px; border-radius:4px; box-shadow:0 1px 3px rgba(0,0,0,0.1); font-size:13px;">
        <div class="header-flex" style="margin-bottom:10px;">
            <h3 style="margin:0;">Import &amp; Auto-Post ERA 835 Remittance</h3>
            <button class="btn btn-danger" style="margin:0;" onclick="switchBillTab('CLAIMS')">Cancel</button>
        </div>
        <p style="font-size:12px; color:#555;">Upload an X12 835 remittance file (or paste raw <code>TRN/CLP/CAS</code> segments below) to auto-post payer payments, CO-45 contractual adjustments, and PR-1/2/3 patient responsibility transfers.</p>
        <input type="file" id="era-file-in" accept=".835,.edi,.txt" style="margin-bottom:10px;" onchange="if(this.files[0]) this.files[0].text().then(t => document.getElementById('era-raw').value = t);">
        <textarea id="era-raw" rows="10" style="font-family:monospace; font-size:11px; margin-bottom:10px;" placeholder="TRN*1*EFT-998877*1234567890~&#10;CLP*CLM-20261122-0001*1*450.00*320.00*30.00*12~&#10;CAS*CO*45*100.00~&#10;CAS*PR*3*30.00~"></textarea>
        <button class="btn" style="background:#27ae60;" onclick="processEra835Payload()">Auto-Post Remittance Transactions</button>
    </div>`;
}

async function processEra835Payload() {
    const raw = (document.getElementById('era-raw')?.value || '').trim();
    if (!raw) return setBillBanner('Paste or upload an ERA 835 file first.', true);

    const segs = raw.replace(/\r?\n/g, '').split('~').map(s => s.trim()).filter(Boolean);
    let traceNum = `ERA-${Date.now().toString().slice(-6)}`;
    let activeClaimId = null;
    let posted = 0, unmatched = 0;
    const posterId = window.g_currentUser?.user_id || 'NULL';

    for (const seg of segs) {
        const f = seg.split('*');
        if (f[0] === 'TRN' && f[2]) {
            traceNum = f[2].trim();
        } else if (f[0] === 'CLP' && f[1]) {
            const ctrlNum = f[1].trim();
            const paidAmt = parseFloat(f[4] || '0');
            const clmRes = await execSQL(`SELECT claim_id, is_locked_gl_closed FROM billing_claim_headers WHERE claim_control_number = ${sqlStr(ctrlNum)} LIMIT 1`);
            if (!Array.isArray(clmRes) || !clmRes.length || clmRes[0].is_locked_gl_closed) {
                activeClaimId = null;
                unmatched++;
                continue;
            }
            activeClaimId = clmRes[0].claim_id;
            if (!isNaN(paidAmt) && paidAmt !== 0) {
                await execSQL(`
                    INSERT INTO billing_remittance_transactions (claim_id, tx_source, tx_type, amount, check_or_eft_trace_number, posted_by_user_id)
                    VALUES (${activeClaimId}, 'PRIMARY_PAYER_ERA_835', 'PAYMENT', ${paidAmt.toFixed(2)}, ${sqlStr(traceNum)}, ${posterId})
                `);
                posted++;
            }
        } else if (f[0] === 'CAS' && activeClaimId) {
            const grp = (f[1] || '').trim();
            const rsn = (f[2] || '').trim();
            const amt = parseFloat(f[3] || '0');
            if (!amt || isNaN(amt)) continue;

            let txType = 'CONTRACTUAL_ADJUSTMENT_CO45';
            if (grp === 'PR' && rsn === '1') txType = 'DEDUCTIBLE_TRANSFER_PR1';
            else if (grp === 'PR' && rsn === '2') txType = 'COINSURANCE_TRANSFER_PR2';
            else if (grp === 'PR' && rsn === '3') txType = 'COPAY_TRANSFER_PR3';
            else if (grp === 'CO' && rsn === '59') txType = 'MPPR_REDUCTION_ADJUSTMENT';

            await execSQL(`
                INSERT INTO billing_remittance_transactions (claim_id, tx_source, tx_type, amount, carc_reason_code, check_or_eft_trace_number, posted_by_user_id)
                VALUES (${activeClaimId}, 'PRIMARY_PAYER_ERA_835', '${txType}', ${amt.toFixed(2)}, ${sqlStr(`${grp}-${rsn}`)}, ${sqlStr(traceNum)}, ${posterId})
            `);
            posted++;
        }
        if (activeClaimId) {
            await recalcClaimBalances(activeClaimId);
            await execSQL(`
                UPDATE billing_claim_headers
                SET claim_status = 'PAID_CLOSED_ZERO_BAL', closed_at = COALESCE(closed_at, datetime('now'))
                WHERE claim_id = ${activeClaimId} AND ABS(remaining_total_balance) < 0.01 AND total_gross_charges > 0 AND is_locked_gl_closed = 0
            `);
        }
    }

    await refreshBillingKpis();
    setBillBanner(`ERA 835 auto-posting complete: ${posted} transaction(s) posted${unmatched ? `, ${unmatched} unmatched/locked claim(s)` : ''}.`, unmatched > 0 && posted === 0);
    switchBillTab('CLAIMS');
}

/* =========================================================================
   TAB 2: FRONT-DESK POS RECEIPTS & REFUNDS
   ========================================================================= */
async function renderPosTab() {
    const rows = await execSQL(`
        SELECT c.pos_collection_id, c.receipt_number, c.collected_at, c.collection_reason,
               c.payment_method, c.amount_collected, c.is_voided, c.void_reason,
               p.mrn, p.last_name || ', ' || p.first_name AS patient_name,
               COALESCE(o.accession_number, '-') AS accession_number,
               u.first_name || ' ' || u.last_name AS collector
        FROM front_desk_pos_collections c
        JOIN patients p ON c.patient_id = p.patient_id
        LEFT JOIN imaging_orders o ON c.order_id = o.order_id
        JOIN staff_users u ON c.collected_by_user_id = u.user_id
        ORDER BY c.collected_at DESC, c.pos_collection_id DESC
        LIMIT 200
    `);

    const cell = 'padding:7px 6px; font-size:12px; border-bottom:1px solid #ecf0f1;';
    const th = `${cell} background:#2c3e50; color:#fff; text-align:left;`;
    let body = '';
    if (!Array.isArray(rows) || !rows.length) {
        body = `<tr><td colspan="8" style="${cell}">No POS receipts recorded yet.</td></tr>`;
    } else {
        for (const r of rows) {
            const voided = Number(r.is_voided) === 1;
            body += `<tr style="${voided ? 'background:#f9ebea; color:#7f8c8d;' : ''}">
                <td style="${cell}"><b>${escAttr(r.receipt_number)}</b></td>
                <td style="${cell}">${escAttr(r.collected_at)}</td>
                <td style="${cell}"><b>${escAttr(r.patient_name)}</b> (${escAttr(r.mrn)})</td>
                <td style="${cell}">${escAttr(r.accession_number)}</td>
                <td style="${cell}">${escAttr(r.collection_reason)}</td>
                <td style="${cell}">${escAttr(r.payment_method)}</td>
                <td style="${cell}; font-weight:bold; color:${voided ? '#95a5a6' : '#27ae60'};">${moneyFmt(r.amount_collected)}</td>
                <td style="${cell}">${voided
                    ? `<span style="color:#c0392b; font-size:11px;">VOID: ${escAttr(r.void_reason || '')}</span>`
                    : `<button class="btn btn-danger" style="padding:2px 7px; font-size:11px; margin:0;" onclick="voidPosReceipt(${r.pos_collection_id})">Void</button>`}
                </td>
            </tr>`;
        }
    }

    document.getElementById('bill-tab-body').innerHTML = `
    <table style="width:100%; border-collapse:collapse; background:#fff; box-shadow:0 1px 3px rgba(0,0,0,0.1);">
        <thead><tr>
            <th style="${th}">Receipt #</th><th style="${th}">Timestamp</th><th style="${th}">Patient</th>
            <th style="${th}">Accession</th><th style="${th}">Reason</th><th style="${th}">Method</th>
            <th style="${th}">Amount</th><th style="${th}">Status / Action</th>
        </tr></thead>
        <tbody>${body}</tbody>
    </table>`;
}

async function newPosReceiptUI() {
    const [pats, orders, staff] = await Promise.all([
        execSQL(`SELECT patient_id, mrn, last_name, first_name FROM patients WHERE is_active = 1 ORDER BY last_name LIMIT 200`),
        execSQL(`SELECT order_id, patient_id, accession_number FROM imaging_orders ORDER BY ordered_at DESC LIMIT 200`),
        execSQL(`SELECT user_id, first_name, last_name FROM staff_users WHERE is_active = 1 ORDER BY last_name`)
    ]);

    const patOpts = (Array.isArray(pats) ? pats : []).map(p => `<option value="${p.patient_id}">${escAttr(p.last_name)}, ${escAttr(p.first_name)} (${escAttr(p.mrn)})</option>`).join('');
    const ordOpts = `<option value="">-- Optional Order --</option>` + (Array.isArray(orders) ? orders : []).map(o => `<option value="${o.order_id}">${escAttr(o.accession_number)}</option>`).join('');
    const stfOpts = (Array.isArray(staff) ? staff : []).map(u => `<option value="${u.user_id}">${escAttr(u.last_name)}, ${escAttr(u.first_name)}</option>`).join('');
    const rcptNum = `RCPT-${new Date().toISOString().slice(0,10).replace(/-/g,'')}-${Math.floor(1000 + Math.random() * 9000)}`;

    document.getElementById('bill-tab-body').innerHTML = `
    <div style="background:#fff; padding:18px; max-width:650px; border-radius:4px; box-shadow:0 1px 3px rgba(0,0,0,0.1); font-size:13px;">
        <div class="header-flex" style="margin-bottom:12px;">
            <h3 style="margin:0;">Record Front-Desk POS Payment / Refund</h3>
            <button class="btn btn-danger" style="margin:0;" onclick="switchBillTab('POS')">Cancel</button>
        </div>

        <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; margin-bottom:10px;">
            <div><label style="font-size:12px;font-weight:bold;">Receipt # *</label><input type="text" id="pos-rcpt" value="${rcptNum}"></div>
            <div><label style="font-size:12px;font-weight:bold;">Collected By *</label><select id="pos-user">${stfOpts}</select></div>
        </div>

        <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; margin-bottom:10px;">
            <div><label style="font-size:12px;font-weight:bold;">Patient *</label><select id="pos-pat">${patOpts}</select></div>
            <div><label style="font-size:12px;font-weight:bold;">Linked Order</label><select id="pos-ord">${ordOpts}</select></div>
        </div>

        <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:10px; margin-bottom:14px;">
            <div><label style="font-size:12px;font-weight:bold;">Collection Reason</label>
                <select id="pos-rsn">
                    <option value="COPAY_AT_CHECKIN">COPAY_AT_CHECKIN</option>
                    <option value="DEDUCTIBLE_ESTIMATE">DEDUCTIBLE_ESTIMATE</option>
                    <option value="SELF_PAY_DISCOUNT_PACKAGE">SELF_PAY_DISCOUNT_PACKAGE</option>
                    <option value="UNINSURED_NON_RESIDENT_FEE">UNINSURED_NON_RESIDENT_FEE</option>
                    <option value="CD_USB_IMAGE_COPY_FEE">CD_USB_IMAGE_COPY_FEE</option>
                    <option value="PRIOR_BALANCE_PAYMENT">PRIOR_BALANCE_PAYMENT</option>
                    <option value="REFUND_OVERPAYMENT">REFUND_OVERPAYMENT (Negative $)</option>
                </select>
            </div>
            <div><label style="font-size:12px;font-weight:bold;">Payment Method</label>
                <select id="pos-meth">
                    <option value="CREDIT_CARD_TERMINAL">CREDIT_CARD_TERMINAL</option>
                    <option value="DEBIT_INTERAC">DEBIT_INTERAC</option>
                    <option value="CASH">CASH</option>
                    <option value="CHEQUE">CHEQUE</option>
                    <option value="ONLINE_PATIENT_PORTAL">ONLINE_PATIENT_PORTAL</option>
                </select>
            </div>
            <div><label style="font-size:12px;font-weight:bold;">Amount ($) *</label><input type="number" step="0.01" id="pos-amt" placeholder="50.00"></div>
        </div>

        <button class="btn" style="background:#27ae60;" onclick="submitPosReceipt()">Post POS Receipt</button>
    </div>`;
}

async function submitPosReceipt() {
    const rcpt = (document.getElementById('pos-rcpt')?.value || '').trim();
    const uid = document.getElementById('pos-user')?.value;
    const pid = document.getElementById('pos-pat')?.value;
    const oid = document.getElementById('pos-ord')?.value || 'NULL';
    const rsn = document.getElementById('pos-rsn')?.value;
    const meth = document.getElementById('pos-meth')?.value;
    const amt = Number(document.getElementById('pos-amt')?.value || 0);

    if (!rcpt || !uid || !pid || !amt || isNaN(amt)) {
        return setBillBanner('Receipt #, Collector, Patient, and non-zero Amount are required.', true);
    }

    const res = await execSQL(`
        INSERT INTO front_desk_pos_collections (
            receipt_number, patient_id, order_id, collected_by_user_id, collection_reason, payment_method, amount_collected
        ) VALUES (
            ${sqlStr(rcpt)}, ${pid}, ${oid}, ${uid}, '${rsn}', '${meth}', ${amt.toFixed(2)}
        )
    `);
    if (res && res.error) return setBillBanner(res.error, true);

    if (oid !== 'NULL') {
        const clm = await execSQL(`SELECT claim_id FROM billing_claim_headers WHERE order_id = ${oid} AND is_locked_gl_closed = 0 LIMIT 1`);
        if (Array.isArray(clm) && clm[0]?.claim_id) {
            const cid = clm[0].claim_id;
            await execSQL(`
                INSERT INTO billing_remittance_transactions (claim_id, tx_source, tx_type, amount, check_or_eft_trace_number, posted_by_user_id)
                VALUES (${cid}, 'FRONT_DESK_POS', 'PATIENT_POS_PAYMENT', ${amt.toFixed(2)}, ${sqlStr(rcpt)}, ${uid})
            `);
            await recalcClaimBalances(cid);
        }
    }

    await refreshBillingKpis();
    setBillBanner(`POS receipt ${rcpt} (${moneyFmt(amt)}) recorded.`);
    switchBillTab('POS');
}

async function voidPosReceipt(posId) {
    const reason = prompt('Enter reason for voiding this POS receipt (receipts cannot be hard-deleted):');
    if (!reason || !reason.trim()) return;
    await execSQL(`
        UPDATE front_desk_pos_collections
        SET is_voided = 1, void_reason = ${sqlStr(reason.trim())}
        WHERE pos_collection_id = ${posId}
    `);
    await refreshBillingKpis();
    setBillBanner(`POS receipt #${posId} marked VOID.`);
    renderPosTab();
}

/* =========================================================================
   WSIB / MVA / GRANT CASE CLASSIFICATION & TARIFF OVERRIDES
   ========================================================================= */
async function editOrderAccidentGrantUI() {
    const orders = await execSQL(`
        SELECT o.order_id, o.accession_number, p.mrn, p.last_name || ', ' || p.first_name AS pat_name, ec.exam_name
        FROM imaging_orders o
        JOIN patients p ON o.patient_id = p.patient_id
        JOIN exam_catalog ec ON o.exam_code = ec.exam_code
        ORDER BY o.ordered_at DESC LIMIT 150
    `);
    const opts = (Array.isArray(orders) ? orders : []).map(o =>
        `<option value="${o.order_id}">${escAttr(o.accession_number)} - ${escAttr(o.pat_name)} (${escAttr(o.exam_name)})</option>`
    ).join('');

    document.getElementById('bill-tab-body').innerHTML = `
    <div style="background:#fff; padding:18px; max-width:720px; border-radius:4px; box-shadow:0 1px 3px rgba(0,0,0,0.1); font-size:13px;">
        <div class="header-flex" style="margin-bottom:12px;">
            <h3 style="margin:0;">WSIB / Motor Vehicle Accident (MVA) / Grant Case Metadata</h3>
            <button class="btn btn-danger" style="margin:0;" onclick="switchBillTab('CLAIMS')">Cancel</button>
        </div>

        <label style="font-size:12px;font-weight:bold;">Select Imaging Order *</label>
        <select id="ag-order" style="margin-bottom:10px;" onchange="loadOrderAccidentGrantData()">${opts}</select>

        <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; margin-bottom:10px;">
            <div><label style="font-size:12px;font-weight:bold;">Claim Classification</label>
                <select id="ag-class">
                    <option value="STANDARD_MEDICAL">STANDARD_MEDICAL</option>
                    <option value="WORKERS_COMP_WSIB">WORKERS_COMP_WSIB</option>
                    <option value="MOTOR_VEHICLE_ACCIDENT_MVA">MOTOR_VEHICLE_ACCIDENT_MVA</option>
                    <option value="CLINICAL_TRIAL_RESEARCH">CLINICAL_TRIAL_RESEARCH</option>
                    <option value="CHARITY_CARE_GRANT">CHARITY_CARE_GRANT</option>
                    <option value="THIRD_PARTY_IME_LEGAL">THIRD_PARTY_IME_LEGAL</option>
                </select>
            </div>
            <div><label style="font-size:12px;font-weight:bold;">WSIB / MVA Claim #</label><input type="text" id="ag-num"></div>
        </div>

        <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; margin-bottom:10px;">
            <div><label style="font-size:12px;font-weight:bold;">Date of Injury / Accident</label><input type="date" id="ag-doi"></div>
            <div><label style="font-size:12px;font-weight:bold;">Employer / Adjuster / Grant Sponsor</label><input type="text" id="ag-emp"></div>
        </div>

        <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; margin-bottom:14px;">
            <div><label style="font-size:12px;font-weight:bold;">Adjuster Phone / Contact</label><input type="text" id="ag-phone"></div>
            <div><label style="font-size:12px;font-weight:bold;">Grant Cost Center Code</label><input type="text" id="ag-grant"></div>
        </div>

        <button class="btn" style="background:#8e44ad;" onclick="saveOrderAccidentGrant()">Save Case Classification</button>
    </div>`;
    loadOrderAccidentGrantData();
}

async function loadOrderAccidentGrantData() {
    const oid = document.getElementById('ag-order')?.value;
    if (!oid) return;
    const rows = await execSQL(`SELECT * FROM order_billing_accident_grant_info WHERE order_id = ${oid} LIMIT 1`);
    const r = (Array.isArray(rows) && rows[0]) ? rows[0] : {};
    document.getElementById('ag-class').value = r.claim_classification || 'STANDARD_MEDICAL';
    document.getElementById('ag-num').value = r.wsib_or_mva_claim_number || '';
    document.getElementById('ag-doi').value = r.date_of_injury_or_accident || '';
    document.getElementById('ag-emp').value = r.employer_or_adjuster_name || '';
    document.getElementById('ag-phone').value = r.adjuster_phone_or_email || '';
    document.getElementById('ag-grant').value = r.grant_cost_center_code || '';
}

async function saveOrderAccidentGrant() {
    const oid = document.getElementById('ag-order')?.value;
    const cls = document.getElementById('ag-class')?.value;
    const num = document.getElementById('ag-num')?.value;
    const doi = document.getElementById('ag-doi')?.value;
    const emp = document.getElementById('ag-emp')?.value;
    const phn = document.getElementById('ag-phone')?.value;
    const grt = document.getElementById('ag-grant')?.value;

    const res = await execSQL(`
        INSERT OR REPLACE INTO order_billing_accident_grant_info (
            order_id, claim_classification, wsib_or_mva_claim_number, date_of_injury_or_accident,
            employer_or_adjuster_name, adjuster_phone_or_email, grant_cost_center_code
        ) VALUES (
            ${oid}, '${cls}', ${sqlStr(num, true)}, ${sqlStr(doi, true)},
            ${sqlStr(emp, true)}, ${sqlStr(phn, true)}, ${sqlStr(grt, true)}
        )
    `);
    if (res && res.error) return setBillBanner(res.error, true);
    setBillBanner(`Saved ${cls} billing classification for Order #${oid}.`);
    switchBillTab('CLAIMS');
}

/* =========================================================================
   TAB 3: FEE SCHEDULES & PAYERS
   ========================================================================= */
async function renderFeesTab() {
    const [payers, fees, exams] = await Promise.all([
        execSQL(`SELECT * FROM billing_payers ORDER BY payer_name`),
        execSQL(`
            SELECT f.*, bp.payer_code, ec.exam_name
            FROM fee_schedule_rates f
            JOIN billing_payers bp ON f.payer_id = bp.payer_id
            JOIN exam_catalog ec ON f.exam_code = ec.exam_code
            ORDER BY bp.payer_code, f.exam_code, f.component_type
        `),
        execSQL(`SELECT exam_code, exam_name, default_cpt_or_ohip_code FROM exam_catalog ORDER BY exam_code`)
    ]);

    const payerOpts = (Array.isArray(payers) ? payers : []).map(p => `<option value="${p.payer_id}">${escAttr(p.payer_code)} - ${escAttr(p.payer_name)}</option>`).join('');
    const examOpts = (Array.isArray(exams) ? exams : []).map(e => `<option value="${escAttr(e.exam_code)}">${escAttr(e.exam_code)} (${escAttr(e.default_cpt_or_ohip_code)})</option>`).join('');

    document.getElementById('bill-tab-body').innerHTML = `
    <div style="display:grid; grid-template-columns:1fr 1.6fr; gap:14px;">
        <div style="background:#fff; padding:14px; border-radius:4px; box-shadow:0 1px 3px rgba(0,0,0,0.1);">
            <h4 style="margin:0 0 8px 0;">Add / Update Fee Schedule Rate</h4>
            <label style="font-size:11px;font-weight:bold;">Payer *</label><select id="fs-payer" style="margin-bottom:6px;">${payerOpts}</select>
            <label style="font-size:11px;font-weight:bold;">Exam *</label><select id="fs-exam" style="margin-bottom:6px;">${examOpts}</select>
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:6px; margin-bottom:6px;">
                <div><label style="font-size:11px;font-weight:bold;">Component</label><select id="fs-comp"><option value="GLOBAL">GLOBAL</option><option value="PROFESSIONAL_26">PROFESSIONAL_26</option><option value="TECHNICAL_TC">TECHNICAL_TC</option></select></div>
                <div><label style="font-size:11px;font-weight:bold;">Billing Code *</label><input type="text" id="fs-code" placeholder="CPT / OHIP"></div>
            </div>
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:6px; margin-bottom:8px;">
                <div><label style="font-size:11px;font-weight:bold;">Gross Charge $</label><input type="number" step="0.01" id="fs-gross" value="350.00"></div>
                <div><label style="font-size:11px;font-weight:bold;">Allowed Fee $</label><input type="number" step="0.01" id="fs-allow" value="265.00"></div>
            </div>
            <label style="font-size:12px; display:inline-flex; align-items:center; gap:5px; margin-bottom:10px;">
                <input type="checkbox" id="fs-auth" style="width:auto;"> Requires Prior Authorization
            </label><br>
            <button class="btn" style="background:#27ae60; margin:0;" onclick="saveFeeRate()">Save Fee Rate</button>
        </div>
        <div style="background:#fff; padding:14px; border-radius:4px; box-shadow:0 1px 3px rgba(0,0,0,0.1); overflow-x:auto;">
            <h4 style="margin:0 0 8px 0;">Contracted Fee Schedule Rates</h4>
            ${buildTable(fees)}
        </div>
    </div>`;
}

async function saveFeeRate() {
    const pid = document.getElementById('fs-payer')?.value;
    const ex = document.getElementById('fs-exam')?.value;
    const comp = document.getElementById('fs-comp')?.value;
    const code = (document.getElementById('fs-code')?.value || '').trim();
    const gross = Number(document.getElementById('fs-gross')?.value || 0);
    const allow = Number(document.getElementById('fs-allow')?.value || 0);
    const auth = document.getElementById('fs-auth')?.checked ? 1 : 0;
    if (!pid || !ex || !code) return setBillBanner('Payer, Exam, and Billing Code are required.', true);

    const res = await execSQL(`
        INSERT OR REPLACE INTO fee_schedule_rates (
            payer_id, exam_code, component_type, billing_code, billed_charge_amount, contracted_allowed_amount, effective_start_date, requires_prior_auth
        ) VALUES (
            ${pid}, ${sqlStr(ex)}, '${comp}', ${sqlStr(code)}, ${gross.toFixed(2)}, ${allow.toFixed(2)}, date('now'), ${auth}
        )
    `);
    if (res && res.error) return setBillBanner(res.error, true);
    setBillBanner(`Saved fee schedule rate for ${ex} (${comp}).`);
    renderFeesTab();
}

/* =========================================================================
   TAB 4: NCCI BUNDLING RULES
   ========================================================================= */
async function renderBundlingTab() {
    const rules = await execSQL(`SELECT * FROM coding_bundling_rules ORDER BY primary_code, secondary_code`);
    document.getElementById('bill-tab-body').innerHTML = `
    <div style="background:#fff; padding:14px; border-radius:4px; box-shadow:0 1px 3px rgba(0,0,0,0.1); margin-bottom:12px;">
        <h4 style="margin:0 0 8px 0;">Add NCCI / OHIP Coding Bundling Rule</h4>
        <div style="display:grid; grid-template-columns:110px 110px 230px 1fr auto; gap:8px; align-items:flex-end;">
            <div><label style="font-size:11px;">Column 1 Code *</label><input type="text" id="br-c1" placeholder="74177"></div>
            <div><label style="font-size:11px;">Column 2 Code *</label><input type="text" id="br-c2" placeholder="74176"></div>
            <div><label style="font-size:11px;">Edit Type</label>
                <select id="br-type">
                    <option value="NCCI_COLUMN1_COLUMN2_BUNDLED">NCCI_COLUMN1_COLUMN2_BUNDLED</option>
                    <option value="MUTUALLY_EXCLUSIVE_NEVER_BILL_TOGETHER">MUTUALLY_EXCLUSIVE_NEVER_BILL_TOGETHER</option>
                    <option value="CONTRAST_SEPARATE_BILLING_PROHIBITED">CONTRAST_SEPARATE_BILLING_PROHIBITED</option>
                    <option value="MPPR_MULTIPLE_PROCEDURE_DISCOUNT">MPPR_MULTIPLE_PROCEDURE_DISCOUNT</option>
                </select>
            </div>
            <div><label style="font-size:11px;">Clinical / Coding Rationale *</label><input type="text" id="br-rat" placeholder="e.g. CT Abd/Pelvis w/ contrast includes w/o contrast"></div>
            <button class="btn" style="background:#27ae60; margin:0;" onclick="saveBundlingRule()">Add Rule</button>
        </div>
    </div>
    <div style="background:#fff; padding:14px; border-radius:4px; box-shadow:0 1px 3px rgba(0,0,0,0.1); overflow-x:auto;">
        ${buildTable(rules)}
    </div>`;
}

async function saveBundlingRule() {
    const c1 = (document.getElementById('br-c1')?.value || '').trim();
    const c2 = (document.getElementById('br-c2')?.value || '').trim();
    const tp = document.getElementById('br-type')?.value;
    const rat = (document.getElementById('br-rat')?.value || '').trim();
    if (!c1 || !c2 || !rat) return setBillBanner('Both codes and rationale are required.', true);

    const res = await execSQL(`
        INSERT INTO coding_bundling_rules (primary_code, secondary_code, rule_type, clinical_rationale)
        VALUES (${sqlStr(c1)}, ${sqlStr(c2)}, '${tp}', ${sqlStr(rat)})
    `);
    if (res && res.error) return setBillBanner(res.error, true);
    setBillBanner(`Added bundling rule ${c1} / ${c2}.`);
    renderBundlingTab();
}