/* ============================================================================
 * RIS Structured Report (XML / DICOM SR) Scraper, Tag Editor,
 * Typst Report Generator, Template Mapper & Secondary Capture DICOM Exporter
 * ============================================================================ */

let g_srTags = [];          // [{ tag, value, section }]
let g_srTemplates = [];     // typst_report_templates rows
let g_srOrders = [];        // imaging_orders + patient info
let g_srMatchedOrder = null;
let g_srLastTypst = '';

function setSrStatus(msg, isErr = false) {
    const el = document.getElementById('sr-status-bar');
    if (!el) return;
    el.style.display = msg ? 'block' : 'none';
    el.style.background = isErr ? '#fdedec' : '#eafaf1';
    el.style.border = `1px solid ${isErr ? '#e74c3c' : '#2ecc71'}`;
    el.style.color = isErr ? '#922b21' : '#1e8449';
    el.innerText = msg;
}

/* --- MAIN WORKSPACE ENTRY (called from admin.js or comms.js) --- */
async function loadStructuredReportWorkspace(preselectOrderId = null) {
    const [images, orders, templates, signers] = await Promise.all([
        execSQL(`
            SELECT di.sop_instance_uid, di.modality, o.order_id, o.accession_number,
                   p.mrn, p.last_name || ', ' || p.first_name AS pat_name, 'PACS' AS src
            FROM dicom_instances di
            JOIN dicom_studies ds ON di.study_id = ds.study_id
            JOIN imaging_orders o ON ds.order_id = o.order_id
            JOIN patients p ON o.patient_id = p.patient_id
            UNION ALL
            SELECT u.sop_instance_uid, COALESCE(u.modality, 'SR'), NULL, COALESCE(u.raw_accession, ''),
                   COALESCE(u.raw_patient_id, ''), COALESCE(u.raw_patient_name, 'Unlinked'), 'UNLINKED'
            FROM dicom_unlinked_queue u
            WHERE u.status = 'UNLINKED'
            ORDER BY src ASC, accession_number DESC
            LIMIT 250
        `),
        execSQL(`
            SELECT o.order_id, o.accession_number, o.patient_id, o.clinical_indication,
                   p.mrn, p.first_name, p.last_name, p.dob, p.biological_sex,
                   ec.exam_name, ec.modality_type,
                   COALESCE(ref.first_name || ' ' || ref.last_name, 'N/A') AS ref_md,
                   COALESCE(f.facility_name, 'Diagnostic Imaging') AS fac_name,
                   COALESCE(f.address, '') AS fac_addr, COALESCE(f.phone, '') AS fac_phone,
                   COALESCE(o.preassigned_study_uid, '1.2.826.0.1.3680043.8.498.' || o.order_id) AS study_uid
            FROM imaging_orders o
            JOIN patients p ON o.patient_id = p.patient_id
            JOIN exam_catalog ec ON o.exam_code = ec.exam_code
            LEFT JOIN staff_users ref ON o.referring_md_id = ref.user_id
            LEFT JOIN facilities f ON o.facility_id = f.facility_id
            WHERE o.workflow_status NOT IN ('CANCELLED', 'NO_SHOW')
            ORDER BY o.order_id DESC LIMIT 300
        `),
        execSQL(`SELECT * FROM typst_report_templates ORDER BY is_default DESC, modality_type, template_code`),
        execSQL(`
            SELECT u.user_id, u.first_name, u.last_name, COALESCE(u.credentials,'') AS credentials,
                   COALESCE(u.npi_or_license,'') AS npi_or_license
            FROM staff_users u JOIN roles r ON u.role_id = r.role_id
            WHERE u.is_active = 1 AND r.can_sign_final_reports = 1
            ORDER BY u.last_name
        `)
    ]);

    g_srOrders = Array.isArray(orders) ? orders : [];
    g_srTemplates = Array.isArray(templates) ? templates : [];
    const imgList = Array.isArray(images) ? images : [];
    const sigList = Array.isArray(signers) ? signers : [];

    const imgOpts = `<option value="">-- Select Stored DICOM / SR Image (${imgList.length}) --</option>` + imgList.map(i =>
        `<option value="${escAttr(i.sop_instance_uid)}" data-order-id="${i.order_id || ''}">[${escAttr(i.src)} / ${escAttr(i.modality)}] ${escAttr(i.accession_number || 'No Acc')} - ${escAttr(i.pat_name)} (${escAttr(i.mrn)})</option>`
    ).join('');

    const tplOpts = g_srTemplates.map(t =>
        `<option value="${escAttr(t.template_code)}">[${escAttr(t.modality_type)}] ${escAttr(t.template_code)} - ${escAttr(t.template_name)}${t.is_default ? ' (Default)' : ''}</option>`
    ).join('');

    const sigOpts = sigList.map(s =>
        `<option value="${s.user_id}" data-lic="${escAttr(s.npi_or_license)}">Dr. ${escAttr(s.first_name)} ${escAttr(s.last_name)}${s.credentials ? ', ' + escAttr(s.credentials) : ''}</option>`
    ).join('');

    const backBtn = (typeof renderAdminToolsBar === 'function' && window.g_currentUser?.role === 'SYSTEM_ADMIN')
        ? renderAdminToolsBar('SR') : '';

    document.getElementById('main-content').innerHTML = `
    ${backBtn}
    <div class="header-flex">
        <h2>Structured Report (XML / DICOM SR) &rarr; Typst Generator</h2>
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <button class="btn" style="background:#3498db; margin:0;" onclick="loadCommQueue()">Comm Queue</button>
            <button class="btn" style="background:#34495e; margin:0;" onclick="loadAdmin()">Administration</button>
        </div>
    </div>

    <div id="sr-status-bar" style="display:none; margin:10px 0; padding:8px 12px; border-radius:4px; font-size:13px; font-weight:bold;"></div>

    <!-- 1. SOURCE IMAGE / XML SCRAPER & PATIENT MATCHING -->
    <div style="background:#fff; padding:14px; border-radius:4px; box-shadow:0 1px 3px rgba(0,0,0,0.1); margin-top:10px; font-size:12px;">
        <div style="display:grid; grid-template-columns:1.6fr auto 1.2fr; gap:10px; align-items:end; margin-bottom:10px;">
            <div>
                <label style="font-weight:bold;">Scrape Stored DICOM / SR Image</label>
                <select id="sr-img-sel">${imgOpts}</select>
            </div>
            <div>
                <button class="btn" style="background:#2980b9; margin:0;" onclick="scrapeSelectedDicomImage()">Scrape Image</button>
                <button class="btn" style="background:#8e44ad; margin:0 0 0 4px;" onclick="document.getElementById('sr-file-in').click()">Upload DICOM / XML</button>
                <input type="file" id="sr-file-in" accept=".dcm,.xml,.sr,.txt,*" style="display:none;" onchange="scrapeUploadedSrFile(this.files[0]); this.value='';">
            </div>
            <div>
                <label style="font-weight:bold;">Report Template (<code>typst_report_templates</code>)</label>
                <select id="sr-tpl-sel" onchange="rebuildSrTypstPreview()">${tplOpts}</select>
            </div>
        </div>

        <div style="display:grid; grid-template-columns:1fr 1.8fr 1fr 0.8fr; gap:10px; align-items:end; background:#eef5fb; border:1px solid #aed6f1; padding:10px; border-radius:4px;">
            <div>
                <label style="font-weight:bold;">Filter Target Patient / Order</label>
                <input type="text" id="sr-ord-flt" placeholder="MRN, Name, Accession..." oninput="filterSrTargetOrders()">
            </div>
            <div>
                <label style="font-weight:bold;">Source Patient &amp; Target Order (Verified) *</label>
                <select id="sr-ord-sel" onchange="onSrTargetOrderChange()"></select>
            </div>
            <div>
                <label style="font-weight:bold;">Signing Radiologist *</label>
                <select id="sr-signer" onchange="rebuildSrTypstPreview()">${sigOpts}</select>
            </div>
            <div>
                <label style="font-weight:bold;">Report Status</label>
                <select id="sr-rep-status" onchange="rebuildSrTypstPreview()">
                    <option value="DRAFT">DRAFT</option>
                    <option value="PRELIMINARY">PRELIMINARY</option>
                    <option value="FINAL" selected>FINAL</option>
                </select>
            </div>
        </div>
        <div id="sr-pat-verify-badge" style="margin-top:8px; font-size:12px;"></div>
    </div>

    <!-- 2. SPLIT PANE: XML/SR TAG EDITOR + LIVE TYPST PDF PREVIEW -->
    <div style="display:grid; grid-template-columns:1.1fr 0.9fr; gap:12px; margin-top:12px; align-items:start;">
        <!-- LEFT: TAG EDITOR -->
        <div style="background:#fff; padding:14px; border-radius:4px; box-shadow:0 1px 3px rgba(0,0,0,0.1); font-size:12px;">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
                <h4 style="margin:0; color:#2c3e50;">Scraped XML / SR Tags &amp; Values Editor</h4>
                <div style="display:flex; gap:6px;">
                    <button class="btn" style="background:#2980b9; margin:0; padding:4px 8px; font-size:11px;" onclick="addSrTagRow()">+ Add Tag</button>
                    <button class="btn" style="background:#8e44ad; margin:0; padding:4px 8px; font-size:11px;" onclick="rebuildSrTypstPreview()">Refresh Preview</button>
                </div>
            </div>
            <div style="font-size:11px; color:#555; margin-bottom:8px;">
                Edit values or assign each tag to a report section (<code>HISTORY</code>, <code>TECHNIQUE</code>, <code>FINDINGS</code>, <code>IMPRESSION</code>). Any template token matching <code>{tag_name}</code> is also substituted directly.
            </div>
            <div id="sr-tags-wrap" style="max-height:380px; overflow-y:auto; border:1px solid #eee; border-radius:4px; padding:6px;"></div>

            <div style="display:flex; flex-wrap:wrap; gap:8px; margin-top:12px;">
                <button class="btn" style="background:#27ae60; margin:0;" onclick="saveSrReportToPatient()">Save &amp; Append Report to Patient</button>
                <button class="btn" style="background:#2c3e50; margin:0;" onclick="exportSrReportAsDicom(false)">Download DICOM Image (.dcm)</button>
                <button class="btn" style="background:#e67e22; margin:0;" onclick="exportSrReportAsDicom(true)">Save Report as DICOM to PACS</button>
            </div>
        </div>

        <!-- RIGHT: LIVE TYPST PDF PREVIEW -->
        <div style="background:#fff; padding:10px; border-radius:4px; box-shadow:0 1px 3px rgba(0,0,0,0.1);">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
                <b style="font-size:12px; color:#2c3e50;">Live Typst PDF Preview</b>
                <span id="sr-active-tpl-badge" style="font-size:11px; background:#34495e; color:#fff; padding:2px 6px; border-radius:3px;"></span>
            </div>
            <div id="sr-typst-preview" style="height:490px; background:#e6e6e6; border-radius:4px; overflow:hidden;"></div>
        </div>
    </div>

    <!-- 3. REPORT <-> TEMPLATE MAPPING REGISTRY -->
    <div style="background:#fff; padding:14px; border-radius:4px; box-shadow:0 1px 3px rgba(0,0,0,0.1); margin-top:14px; font-size:12px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
            <h4 style="margin:0; color:#2c3e50;">Report &harr; Template Correspondence Registry (<code>report_typst_documents</code>)</h4>
            <button class="btn" style="background:#3498db; margin:0; padding:4px 10px; font-size:11px;" onclick="refreshSrTemplateMappingTable()">Refresh</button>
        </div>
        <div id="sr-mapping-wrap">Loading...</div>
    </div>`;

    filterSrTargetOrders(preselectOrderId);
    renderSrTagEditor();
    refreshSrTemplateMappingTable();
}

/* --- SCRAPING ENGINE (XML PAYLOADS + NATIVE DICOM SR TAGS) --- */
async function scrapeSelectedDicomImage() {
    const sel = document.getElementById('sr-img-sel');
    const sop = sel?.value;
    if (!sop) return setSrStatus('Select a DICOM / SR image first.', true);
    const linkedOrderId = sel.options[sel.selectedIndex]?.dataset.orderId || null;

    setSrStatus(`Fetching & scraping ${sop}...`);
    try {
        const res = await fetch('/download?sop=' + encodeURIComponent(sop));
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = await res.arrayBuffer();
        parseSrBufferAndBind(buf, linkedOrderId, sop);
    } catch (e) {
        setSrStatus(`Failed to fetch image: ${e.message}`, true);
    }
}

async function scrapeUploadedSrFile(file) {
    if (!file) return;
    const buf = await file.arrayBuffer();
    parseSrBufferAndBind(buf, null, file.name);
}

function parseSrBufferAndBind(buf, knownOrderId = null, sourceLabel = '') {
    const u8 = new Uint8Array(buf);
    const extracted = [];
    const seen = new Set();
    const pushTag = (tag, value, section = 'FINDINGS') => {
        const k = String(tag || '').trim();
        const v = String(value || '').trim();
        if (!k || !v) return;
        const sig = `${k.toLowerCase()}::${v}`;
        if (seen.has(sig)) return;
        seen.add(sig);
        extracted.push({ tag: k, value: v, section });
    };

    const guessSection = (name) => {
        const n = name.toLowerCase();
        if (n.includes('impression') || n.includes('conclusion') || n.includes('summary') || n.includes('diagnos')) return 'IMPRESSION';
        if (n.includes('technique') || n.includes('protocol') || n.includes('method')) return 'TECHNIQUE';
        if (n.includes('history') || n.includes('indication') || n.includes('clinical')) return 'HISTORY';
        if (n.includes('patient') || n.includes('accession') || n.includes('mrn') || n.includes('modality') || n.includes('study')) return 'META';
        return 'FINDINGS';
    };

    // 1. Decode Latin-1 text view to detect embedded XML blocks (e.g., Encapsulated CDA/XML SR or raw XML)
    let rawStr = '';
    const maxScan = Math.min(u8.length, 2 * 1024 * 1024);
    for (let i = 0; i < maxScan; i++) {
        const c = u8[i];
        rawStr += (c === 9 || c === 10 || c === 13 || (c >= 32 && c <= 126)) ? String.fromCharCode(c) : ' ';
    }

    const xmlStart = rawStr.search(/<\?xml\b|<ClinicalDocument\b|<StructuredReport\b|<DicomStructuredReport\b|<Report\b|<report\b/i);
    if (xmlStart >= 0) {
        const xmlSlice = rawStr.slice(xmlStart).trim();
        const lastGt = xmlSlice.lastIndexOf('>');
        const xmlCandidate = lastGt > 0 ? xmlSlice.slice(0, lastGt + 1) : xmlSlice;
        try {
            const doc = new DOMParser().parseFromString(xmlCandidate, 'text/xml');
            if (!doc.querySelector('parsererror')) {
                const walk = (node, prefix = '') => {
                    const kids = Array.from(node.children || []);
                    const name = node.localName || node.tagName || '';
                    if (kids.length === 0) {
                        const txt = (node.textContent || '').trim();
                        if (txt) pushTag(prefix ? `${prefix}_${name}` : name, txt, guessSection(name));
                    } else {
                        // Also capture useful attributes like code/displayName/value
                        const disp = node.getAttribute?.('displayName') || node.getAttribute?.('name') || node.getAttribute?.('title');
                        const valAttr = node.getAttribute?.('value');
                        if (disp && valAttr) pushTag(disp, valAttr, guessSection(disp));
                        kids.forEach(ch => walk(ch, name && name !== 'root' ? name : prefix));
                    }
                };
                if (doc.documentElement) walk(doc.documentElement, '');
            }
        } catch (e) {}

        // Fallback regex scraper for simple XML fragments if strict XML parser rejected trailing DICOM bytes
        if (extracted.length === 0) {
            const re = /<([A-Za-z_][\w:.-]{1,48})(?:\s[^>]*)?>([^<]{1,1000})<\/\1>/g;
            let m;
            while ((m = re.exec(xmlCandidate)) !== null) {
                pushTag(m[1], m[2], guessSection(m[1]));
            }
        }
    }

    // 2. Scan native DICOM Header & SR Content Sequence tags
    const dcmMeta = scrapeNativeDicomSrTags(buf);
    if (dcmMeta.accession) pushTag('AccessionNumber', dcmMeta.accession, 'META');
    if (dcmMeta.mrn)       pushTag('PatientID_MRN',   dcmMeta.mrn,       'META');
    if (dcmMeta.patName)   pushTag('PatientName',     dcmMeta.patName,   'META');
    if (dcmMeta.modality)  pushTag('Modality',        dcmMeta.modality,  'META');
    if (dcmMeta.studyDesc) pushTag('StudyDescription',dcmMeta.studyDesc, 'TECHNIQUE');
    dcmMeta.srItems.forEach(it => pushTag(it.tag, it.value, guessSection(it.tag)));

    g_srTags = extracted;
    renderSrTagEditor();

    // 3. Auto-match source patient & order (knownOrderId -> Accession -> MRN)
    let matched = null;
    if (knownOrderId) {
        matched = g_srOrders.find(o => String(o.order_id) === String(knownOrderId));
    }
    const accTag = dcmMeta.accession || extracted.find(t => /accession/i.test(t.tag))?.value || '';
    const mrnTag = dcmMeta.mrn || extracted.find(t => /(^mrn$|patient.?id)/i.test(t.tag))?.value || '';

    if (!matched && accTag) {
        matched = g_srOrders.find(o => o.accession_number.toLowerCase() === accTag.toLowerCase());
    }
    if (!matched && mrnTag) {
        matched = g_srOrders.find(o => o.mrn.toLowerCase() === mrnTag.toLowerCase());
    }

    if (matched) {
        const ordSel = document.getElementById('sr-ord-sel');
        if (ordSel) { ordSel.value = String(matched.order_id); onSrTargetOrderChange(); }
        autoSelectSrTemplate(matched.modality_type);
        setSrStatus(`Scraped ${extracted.length} tag(s) from ${sourceLabel}. Matched source patient: ${matched.last_name}, ${matched.first_name} (${matched.mrn}) / ${matched.accession_number}.`);
    } else {
        autoSelectSrTemplate(dcmMeta.modality || 'ALL');
        setSrStatus(`Scraped ${extracted.length} tag(s) from ${sourceLabel}. No exact MRN/Accession match — verify target patient/order before saving.`, extracted.length === 0);
    }
    rebuildSrTypstPreview();
}

function scrapeNativeDicomSrTags(buf) {
    const res = { accession: '', mrn: '', patName: '', modality: '', studyDesc: '', srItems: [] };
    if (!buf || buf.byteLength < 136) return res;
    const u8 = new Uint8Array(buf), dv = new DataView(buf);
    let off = (u8[128] === 68 && u8[129] === 73 && u8[130] === 67 && u8[131] === 77) ? 132 : 0;
    const limit = Math.min(buf.byteLength, 2 * 1024 * 1024);
    let lastConcept = '';

    while (off + 8 <= limit) {
        const g = dv.getUint16(off, true), e = dv.getUint16(off + 2, true);
        if (g === 0x7FE0 && e === 0x0010) break;
        if (g === 0xFFFE) { off += 8; continue; } // Sequence item/delimitation header
        off += 4;

        const c1 = u8[off], c2 = u8[off + 1];
        let len = 0, isSq = false;
        if (c1 >= 65 && c1 <= 90 && c2 >= 65 && c2 <= 90) {
            const vr = String.fromCharCode(c1, c2);
            off += 2;
            isSq = (vr === 'SQ');
            if (['OB','OW','OF','SQ','UT','UN','UR','UC','OD','OL'].includes(vr)) {
                if (off + 6 > limit) break;
                off += 2; len = dv.getUint32(off, true); off += 4;
            } else {
                len = dv.getUint16(off, true); off += 2;
            }
        } else {
            len = dv.getUint32(off, true); off += 4;
            if (len === 0xFFFFFFFF) isSq = true;
        }

        if (isSq || len === 0xFFFFFFFF) continue; // Descend into sequence items
        if (off + len > limit) break;

        if (len > 0 && len < 4096) {
            let v = '';
            for (let k = 0; k < len; k++) if (u8[off + k] >= 9) v += String.fromCharCode(u8[off + k]);
            v = v.replace(/\0/g, '').trim();
            if (g === 0x0008 && e === 0x0050) res.accession = v;
            else if (g === 0x0010 && e === 0x0020) res.mrn = v;
            else if (g === 0x0010 && e === 0x0010) res.patName = v;
            else if (g === 0x0008 && e === 0x0060) res.modality = v;
            else if (g === 0x0008 && e === 0x1030) res.studyDesc = v;
            else if (g === 0x0008 && e === 0x0104) lastConcept = v; // Code Meaning
            else if (g === 0x0040 && (e === 0xA160 || e === 0xA30A || e === 0xA123)) {
                res.srItems.push({ tag: lastConcept || `SR_${e.toString(16).toUpperCase()}`, value: v });
                lastConcept = '';
            }
        }
        off += len;
    }
    return res;
}

/* --- TAG & VALUE EDITOR --- */
function renderSrTagEditor() {
    const wrap = document.getElementById('sr-tags-wrap');
    if (!wrap) return;
    if (!g_srTags.length) {
        wrap.innerHTML = '<div style="padding:10px; color:#7f8c8d;">No tags loaded yet. Scrape a DICOM/SR image, upload an XML/SR file, or click <b>+ Add Tag</b>.</div>';
        return;
    }
    const secs = ['FINDINGS', 'IMPRESSION', 'TECHNIQUE', 'HISTORY', 'META'];
    wrap.innerHTML = g_srTags.map((t, idx) => `
        <div style="display:grid; grid-template-columns:1.1fr 1.6fr 0.75fr auto; gap:5px; align-items:center; margin-bottom:5px;">
            <input type="text" value="${escAttr(t.tag)}" placeholder="Tag Name" style="font-family:monospace; font-size:11px; padding:4px;"
                   oninput="g_srTags[${idx}].tag=this.value; rebuildSrTypstPreview();">
            <input type="text" value="${escAttr(t.value)}" placeholder="Value" style="font-size:11px; padding:4px;"
                   oninput="g_srTags[${idx}].value=this.value; rebuildSrTypstPreview();">
            <select style="font-size:11px; padding:4px;" onchange="g_srTags[${idx}].section=this.value; rebuildSrTypstPreview();">
                ${secs.map(s => `<option value="${s}" ${t.section === s ? 'selected' : ''}>${s}</option>`).join('')}
            </select>
            <button type="button" class="btn btn-danger" style="margin:0; padding:3px 7px; font-size:11px;" onclick="g_srTags.splice(${idx},1); renderSrTagEditor(); rebuildSrTypstPreview();">X</button>
        </div>`).join('');
}

function addSrTagRow() {
    g_srTags.push({ tag: 'CustomFinding', value: '', section: 'FINDINGS' });
    renderSrTagEditor();
}

/* --- PATIENT / ORDER MATCHING & TEMPLATE SELECTION --- */
function filterSrTargetOrders(preselectOrderId = null) {
    const q = (document.getElementById('sr-ord-flt')?.value || '').trim().toLowerCase();
    const sel = document.getElementById('sr-ord-sel');
    if (!sel) return;
    const prev = preselectOrderId || sel.value;
    const list = q
        ? g_srOrders.filter(o => `${o.accession_number} ${o.last_name} ${o.first_name} ${o.mrn} ${o.exam_name}`.toLowerCase().includes(q))
        : g_srOrders;
    sel.innerHTML = list.map(o =>
        `<option value="${o.order_id}">${escAttr(o.accession_number)} | ${escAttr(o.last_name)}, ${escAttr(o.first_name)} (${escAttr(o.mrn)}) [${o.modality_type}]</option>`
    ).join('');
    if (prev && list.some(o => String(o.order_id) === String(prev))) sel.value = String(prev);
    onSrTargetOrderChange();
}

function onSrTargetOrderChange() {
    const oid = document.getElementById('sr-ord-sel')?.value;
    g_srMatchedOrder = g_srOrders.find(o => String(o.order_id) === String(oid)) || null;
    const badge = document.getElementById('sr-pat-verify-badge');
    if (badge) {
        badge.innerHTML = g_srMatchedOrder
            ? `<span style="color:#1e8449; font-weight:bold;">Target Patient Confirmed:</span> ${escAttr(g_srMatchedOrder.last_name)}, ${escAttr(g_srMatchedOrder.first_name)} (MRN: <b>${escAttr(g_srMatchedOrder.mrn)}</b>, DOB: ${g_srMatchedOrder.dob}) &bull; Order <b>${escAttr(g_srMatchedOrder.accession_number)}</b> [${g_srMatchedOrder.modality_type}]`
            : `<span style="color:#c0392b; font-weight:bold;">No target patient/order selected.</span>`;
    }
    if (g_srMatchedOrder) autoSelectSrTemplate(g_srMatchedOrder.modality_type);
    rebuildSrTypstPreview();
}

function autoSelectSrTemplate(modality) {
    const sel = document.getElementById('sr-tpl-sel');
    if (!sel || !g_srTemplates.length) return;
    const exact = g_srTemplates.find(t => t.modality_type === modality);
    const def = g_srTemplates.find(t => t.is_default) || g_srTemplates[0];
    sel.value = (exact || def).template_code;
}

/* --- TYPST GENERATION & LIVE PDF PREVIEW --- */
function compileSrSections() {
    const bySec = { HISTORY: [], TECHNIQUE: [], FINDINGS: [], IMPRESSION: [] };
    g_srTags.forEach(t => {
        if (!t.tag.trim() || !t.value.trim()) return;
        if (bySec[t.section]) bySec[t.section].push(`${t.tag}: ${t.value}`);
    });
    const o = g_srMatchedOrder || {};
    return {
        history:    bySec.HISTORY.join('\n')    || o.clinical_indication || 'Structured report import.',
        technique:  bySec.TECHNIQUE.join('\n')  || `${o.modality_type || 'SR'} ${o.exam_name || 'Structured Report'} protocol.`,
        findings:   bySec.FINDINGS.join('\n')   || 'See structured measurements.',
        impression: bySec.IMPRESSION.join('\n') || bySec.FINDINGS.slice(0, 3).join('\n') || 'Structured report documented.'
    };
}

function rebuildSrTypstPreview() {
    const tplCode = document.getElementById('sr-tpl-sel')?.value || '';
    const tpl = g_srTemplates.find(t => t.template_code === tplCode) || g_srTemplates[0];
    const badge = document.getElementById('sr-active-tpl-badge');
    if (badge) badge.innerText = tpl ? `Template: ${tpl.template_code}` : 'No Template';
    if (!tpl) return;

    const o = g_srMatchedOrder || {};
    const sec = compileSrSections();
    const sigSel = document.getElementById('sr-signer');
    const sigTxt = sigSel?.options[sigSel.selectedIndex]?.text?.replace(/^Dr\.\s*/i, '') || 'Unsigned';
    const sigLic = sigSel?.options[sigSel.selectedIndex]?.dataset.lic || '';
    const repStatus = document.getElementById('sr-rep-status')?.value || 'FINAL';
    const nowStr = new Date().toISOString().replace('T', ' ').slice(0, 19);
    const escT = s => String(s || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');

    let src = tpl.typst_markup;
    const tokens = {
        '{facility_name}': escT(o.fac_name || 'Diagnostic Imaging'),
        '{facility_address}': escT(o.fac_addr || ''),
        '{facility_phone}': escT(o.fac_phone || ''),
        '{patient_name}': escT(o.last_name ? `${o.last_name}, ${o.first_name}` : 'Unassigned Patient'),
        '{accession}': escT(o.accession_number || 'N/A'),
        '{mrn}': escT(o.mrn || 'N/A'),
        '{dob}': escT(o.dob || ''),
        '{sex}': escT(o.biological_sex || ''),
        '{exam_name}': escT(o.exam_name || 'Structured Report'),
        '{modality}': escT(o.modality_type || 'SR'),
        '{referring_md}': escT(o.ref_md || 'N/A'),
        '{radiologist}': escT(sigTxt),
        '{radiologist_license}': escT(sigLic),
        '{report_status}': escT(repStatus),
        '{version}': '1',
        '{signed_at}': nowStr,
        '{clinical_history}': sec.history,
        '{comparison}': 'None available.',
        '{technique}': sec.technique,
        '{findings}': sec.findings,
        '{impression}': sec.impression,
        '{standardized_assessment}': ''
    };
    Object.entries(tokens).forEach(([k, v]) => { src = src.split(k).join(v); });
    // Substitute any custom {xml_tag} placeholders directly in the template
    g_srTags.forEach(t => {
        if (t.tag.trim()) src = src.split(`{${t.tag.trim()}}`).join(t.value || '');
    });

    g_srLastTypst = src;
    if (window.TypstJS) {
        TypstJS.mountViewer('sr-typst-preview', src, { filename: `${o.accession_number || 'structured_report'}.pdf` });
    }
}

/* --- SAVE & APPEND TO SOURCE PATIENT (RESPECTING trg_immutable_signed_reports) --- */
async function saveSrReportToPatient() {
    if (!g_srMatchedOrder) return setSrStatus('Select and verify a target patient/order first.', true);
    const signerId = document.getElementById('sr-signer')?.value;
    if (!signerId) return setSrStatus('Select a signing radiologist.', true);

    const o = g_srMatchedOrder;
    const sec = compileSrSections();
    const tplCode = document.getElementById('sr-tpl-sel')?.value || 'STANDARD_RADIOLOGY_REPORT';
    let targetStatus = document.getElementById('sr-rep-status')?.value || 'FINAL';

    // Check existing reports on this order so we safely append an ADDENDUM if a FINAL report exists
    const existing = await execSQL(`
        SELECT report_id, version_number, report_status
        FROM radiology_reports
        WHERE order_id = ${o.order_id}
        ORDER BY version_number DESC, report_id DESC LIMIT 1
    `);
    let parentId = 'NULL', verNum = 1;
    if (Array.isArray(existing) && existing.length) {
        verNum = (existing[0].version_number || 1) + 1;
        parentId = existing[0].report_id;
        if (existing[0].report_status === 'FINAL' && targetStatus === 'FINAL') {
            targetStatus = 'ADDENDUM';
        }
    }

    const finalTs = (targetStatus === 'FINAL' || targetStatus === 'ADDENDUM') ? "datetime('now')" : 'NULL';
    const prelimTs = targetStatus === 'PRELIMINARY' ? "datetime('now')" : 'NULL';

    const ins = await execSQL(`
        INSERT INTO radiology_reports (
            order_id, version_number, parent_report_id, signing_radiologist_id, report_status,
            clinical_history_section, comparison_studies_section, technique_section,
            findings_section, impression_section, preliminary_released_at, final_signed_at
        ) VALUES (
            ${o.order_id}, ${verNum}, ${parentId}, ${signerId}, '${targetStatus}',
            ${sqlStr(sec.history, true)}, 'Structured Report Import', ${sqlStr(sec.technique)},
            ${sqlStr(sec.findings)}, ${sqlStr(sec.impression)}, ${prelimTs}, ${finalTs}
        )
    `);
    if (ins && ins.error) return setSrStatus(ins.error, true);

    const idRes = await execSQL(`SELECT MAX(report_id) AS id FROM radiology_reports WHERE order_id = ${o.order_id}`);
    const reportId = idRes?.[0]?.id;
    if (reportId) {
        rebuildSrTypstPreview();
        await execSQL(`
            INSERT INTO report_typst_documents (report_id, order_id, typst_source, template_name, updated_at)
            VALUES (${reportId}, ${o.order_id}, ${sqlStr(g_srLastTypst)}, ${sqlStr(tplCode)}, datetime('now'))
            ON CONFLICT(report_id) DO UPDATE SET
                typst_source = excluded.typst_source,
                template_name = excluded.template_name,
                updated_at = datetime('now')
        `);
    }

    setSrStatus(`Saved Report #${reportId} (${targetStatus} v${verNum}) to ${o.last_name}, ${o.first_name} (${o.accession_number}) using template ${tplCode}.`);
    refreshSrTemplateMappingTable();
}

/* --- REPORT <-> TEMPLATE MAPPING REGISTRY --- */
async function refreshSrTemplateMappingTable() {
    const wrap = document.getElementById('sr-mapping-wrap');
    if (!wrap) return;
    const rows = await execSQL(`
        SELECT r.report_id, r.order_id, r.version_number, r.report_status,
               o.accession_number, ec.modality_type, ec.exam_name,
               p.last_name || ', ' || p.first_name AS patient_name, p.mrn,
               COALESCE(d.template_name, 'UNMAPPED') AS template_code,
               COALESCE(t.template_name, 'Default / Custom') AS template_label,
               COALESCE(d.updated_at, r.final_signed_at, r.dictated_at) AS updated_at
        FROM radiology_reports r
        JOIN imaging_orders o ON r.order_id = o.order_id
        JOIN patients p ON o.patient_id = p.patient_id
        JOIN exam_catalog ec ON o.exam_code = ec.exam_code
        LEFT JOIN report_typst_documents d ON r.report_id = d.report_id
        LEFT JOIN typst_report_templates t ON d.template_name = t.template_code
        ORDER BY r.report_id DESC LIMIT 100
    `);
    if (!Array.isArray(rows) || !rows.length) {
        wrap.innerHTML = '<p style="color:#7f8c8d;">No reports recorded yet.</p>';
        return;
    }

    const cell = 'padding:6px 5px; border-bottom:1px solid #ecf0f1; font-size:12px;';
    const th = `${cell} background:#2c3e50; color:#fff; text-align:left;`;
    wrap.innerHTML = `
    <table style="width:100%; border-collapse:collapse;">
        <thead><tr>
            <th style="${th}">Report #</th><th style="${th}">Patient / Accession</th><th style="${th}">Exam</th>
            <th style="${th}">Status</th><th style="${th}">Matched Template Code</th><th style="${th}">Actions</th>
        </tr></thead>
        <tbody>${rows.map(r => `
            <tr>
                <td style="${cell}"><b>#${r.report_id}</b> (v${r.version_number})</td>
                <td style="${cell}"><b>${escAttr(r.patient_name)}</b> (${escAttr(r.mrn)})<div style="font-size:10px;color:#555;">${escAttr(r.accession_number)}</div></td>
                <td style="${cell}">[${r.modality_type}] ${escAttr(r.exam_name)}</td>
                <td style="${cell}">${r.report_status}</td>
                <td style="${cell}"><span style="background:#34495e;color:#fff;padding:2px 5px;border-radius:3px;font-size:10px;font-weight:bold;">${escAttr(r.template_code)}</span> <span style="font-size:11px;color:#555;">${escAttr(r.template_label)}</span></td>
                <td style="${cell} white-space:nowrap;">
                    <button class="btn" style="background:#8e44ad; padding:3px 7px; font-size:11px; margin:0 3px 0 0;" onclick="previewCommPaperReport(${r.report_id})">Preview PDF</button>
                    <a class="btn" style="background:#2980b9; padding:3px 7px; font-size:11px; margin:0; text-decoration:none;" href="/api/report_pdf?report_id=${r.report_id}" target="_blank">Server PDF</a>
                </td>
            </tr>`).join('')}
        </tbody>
    </table>`;
}

/* --- OPTIONAL SECONDARY CAPTURE DICOM IMAGE EXPORT --- */
function buildSecondaryCaptureDicomBytes(o, reportText) {
    const W = 800, H = 1040;
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#000000';
    ctx.font = 'bold 20px sans-serif';
    ctx.fillText(o.fac_name || 'Diagnostic Imaging Report', 40, 46);
    ctx.font = '13px monospace';
    ctx.fillText(`Patient: ${o.last_name || ''}, ${o.first_name || ''}   MRN: ${o.mrn || ''}   DOB: ${o.dob || ''}`, 40, 74);
    ctx.fillText(`Accession: ${o.accession_number || ''}   Exam: ${o.exam_name || ''} [${o.modality_type || 'SR'}]`, 40, 94);
    ctx.fillRect(40, 106, W - 80, 2);

    ctx.font = '14px monospace';
    let y = 132;
    const lines = String(reportText || '').split('\n');
    for (const rawLine of lines) {
        const chunks = rawLine.match(/.{1,82}/g) || [''];
        for (const ch of chunks) {
            if (y > H - 30) break;
            ctx.fillText(ch, 40, y);
            y += 20;
        }
    }

    const rgba = ctx.getImageData(0, 0, W, H).data;
    const gray = new Uint8Array(W * H);
    for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
        gray[i] = Math.round(0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2]);
    }

    // Assemble Explicit VR Little Endian Secondary Capture DICOM
    const parts = [];
    const preamble = new Uint8Array(132);
    preamble.set([68, 73, 67, 77], 128); // "DICM"
    parts.push(preamble);

    const enc = new TextEncoder();
    const pushStr = (g, e, vr, val) => {
        let b = enc.encode(String(val || ''));
        if (b.length & 1) { const p = new Uint8Array(b.length + 1); p.set(b); p[b.length] = (vr === 'UI' ? 0 : 32); b = p; }
        const h = new Uint8Array(8);
        const dv = new DataView(h.buffer);
        dv.setUint16(0, g, true); dv.setUint16(2, e, true);
        h[4] = vr.charCodeAt(0); h[5] = vr.charCodeAt(1);
        dv.setUint16(6, b.length, true);
        parts.push(h, b);
    };
    const pushUS = (g, e, val) => {
        const b = new Uint8Array(10);
        const dv = new DataView(b.buffer);
        dv.setUint16(0, g, true); dv.setUint16(2, e, true);
        b[4] = 85; b[5] = 83; // 'US'
        dv.setUint16(6, 2, true); dv.setUint16(8, val, true);
        parts.push(b);
    };

    const ts = new Date();
    const pad = n => String(n).padStart(2, '0');
    const da = `${ts.getFullYear()}${pad(ts.getMonth() + 1)}${pad(ts.getDate())}`;
    const tm = `${pad(ts.getHours())}${pad(ts.getMinutes())}${pad(ts.getSeconds())}`;
    const sopUid = `1.2.826.0.1.3680043.8.498.SC.${Date.now()}`;

    pushStr(0x0002, 0x0010, 'UI', '1.2.840.10008.1.2.1');
    pushStr(0x0008, 0x0016, 'UI', '1.2.840.10008.5.1.4.1.1.7'); // Secondary Capture Image Storage
    pushStr(0x0008, 0x0018, 'UI', sopUid);
    pushStr(0x0008, 0x0020, 'DA', da);
    pushStr(0x0008, 0x0030, 'TM', tm);
    pushStr(0x0008, 0x0050, 'SH', o.accession_number || '');
    pushStr(0x0008, 0x0060, 'CS', 'OT');
    pushStr(0x0008, 0x1030, 'LO', o.exam_name || 'Structured Report');
    pushStr(0x0008, 0x103E, 'LO', 'Structured Report (Secondary Capture)');
    pushStr(0x0010, 0x0010, 'PN', `${(o.last_name || '').toUpperCase()}^${(o.first_name || '').toUpperCase()}`);
    pushStr(0x0010, 0x0020, 'LO', o.mrn || '');
    pushStr(0x0010, 0x0030, 'DA', (o.dob || '').replace(/-/g, ''));
    pushStr(0x0010, 0x0040, 'CS', o.biological_sex || 'O');
    pushStr(0x0020, 0x000D, 'UI', o.study_uid || sopUid);
    pushStr(0x0020, 0x000E, 'UI', `${o.study_uid || sopUid}.99`);
    pushUS(0x0028, 0x0002, 1);
    pushStr(0x0028, 0x0004, 'CS', 'MONOCHROME2');
    pushUS(0x0028, 0x0010, H);
    pushUS(0x0028, 0x0011, W);
    pushUS(0x0028, 0x0100, 8);
    pushUS(0x0028, 0x0101, 8);
    pushUS(0x0028, 0x0102, 7);
    pushUS(0x0028, 0x0103, 0);

    // PixelData (7FE0,0010) OB
    const pxHdr = new Uint8Array(12);
    const pdv = new DataView(pxHdr.buffer);
    pdv.setUint16(0, 0x7FE0, true); pdv.setUint16(2, 0x0010, true);
    pxHdr[4] = 79; pxHdr[5] = 66; // 'OB'
    pdv.setUint32(8, gray.length, true);
    parts.push(pxHdr, gray);

    const total = parts.reduce((s, p) => s + p.length, 0);
    const out = new Uint8Array(total);
    let pos = 0;
    for (const p of parts) { out.set(p, pos); pos += p.length; }
    return out;
}

async function exportSrReportAsDicom(uploadToPacs = false) {
    if (!g_srMatchedOrder) return setSrStatus('Select a target patient/order before exporting to DICOM.', true);
    const sec = compileSrSections();
    const bodyText =
        `CLINICAL HISTORY\n${sec.history}\n\n` +
        `TECHNIQUE\n${sec.technique}\n\n` +
        `FINDINGS\n${sec.findings}\n\n` +
        `IMPRESSION\n${sec.impression}`;

    const dcmBytes = buildSecondaryCaptureDicomBytes(g_srMatchedOrder, bodyText);
    const blob = new Blob([dcmBytes], { type: 'application/dicom' });
    const fileName = `SR_${g_srMatchedOrder.accession_number || g_srMatchedOrder.order_id}.dcm`;

    if (!uploadToPacs) {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = fileName;
        a.click();
        setSrStatus(`Downloaded Secondary Capture DICOM report (${fileName}).`);
        return;
    }

    const fd = new FormData();
    fd.append('file', blob, fileName);
    const res = await fetch(`/upload_new?acc=${encodeURIComponent(g_srMatchedOrder.accession_number)}`, { method: 'POST', body: fd });
    const data = await res.json();
    if (data.error) return setSrStatus(`PACS upload failed: ${data.error}`, true);
    setSrStatus(`Secondary Capture DICOM report attached to ${g_srMatchedOrder.accession_number} in PACS (SOP: ${data.sop}).`);
}