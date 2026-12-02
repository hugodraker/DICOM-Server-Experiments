/* ============================================================================
 * RIS Embeddable HL7 MLLP Server & Inbound Parser Library (Single-Header)
 *
 * ADVANCED MODE:
 *   When this header is included, its implementations take precedence and
 *   ris.c automatically falls back (its duplicate functions/globals are
 *   wrapped in #ifndef HL7_H guards). Public entry points use the same
 *   signatures ris.c calls, so call sites never change:
 *
 *     - PollMllpServer(void)               -> uses g_db
 *     - ProcessMllpMessage(sock, msg)      -> adapter over ProcessMllpMessageDb
 *     - HandleApiHl7Inbound(sock, body)    -> uses g_db
 *   Advanced internals take an explicit sqlite3* handle:
 *     - ProcessMllpMessageDb(db, sock, msg)
 *     - AutoProcessHl7PayloadInDB(db, raw, ctrlId, msgType, errOut, errSz)
 *
 * Designed to work seamlessly with ris_server.h and ris.c
 * Public Domain / No Warranty
 * ============================================================================ */

#ifndef HL7_H
#define HL7_H

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0501
#endif

#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <ctype.h>
#include "sqlite3.h"
#include "ris_server.h"

#pragma comment(lib, "ws2_32.lib")
#pragma comment(lib, "kernel32.lib")

#ifdef __cplusplus
extern "C" {
#endif

/* ===== HL7 & MLLP Constants ===== */
#define MAX_MLLP_CLIENTS 16
#define MLLP_BUF_SIZE    65536

/* ===== Global State (ris.c guards its copies with #ifndef HL7_H) ===== */
static int    g_MllpPort = 2575;
static SOCKET g_listenSocketMllp = INVALID_SOCKET;
static SOCKET g_mllpClients[MAX_MLLP_CLIENTS];
static char  *g_mllpBufs[MAX_MLLP_CLIENTS];
static int    g_mllpLens[MAX_MLLP_CLIENTS];

/* ===== Helpers provided by ris.c ===== */
void SetNonBlocking(SOCKET sock);
void SendHttpResponse(SOCKET sock, const char* contentType, const char* body, int bodyLen);
void SendBufferCompletely(SOCKET sock, const char* buf, int len);
static char* StrIStr(const char* haystack, const char* needle);

/* ===== Function Prototypes ===== */
static const char* FindHl7Segment(const char *msg, const char *segName);
static void        ExtractHl7Field(const char *seg, int fieldIdx, char *out, size_t outSz);
static void        ExtractHl7Comp(const char *field, int compIdx, char *out, size_t outSz);
static void        SendMllpAck(SOCKET sock, const char *sendApp, const char *sendFac, const char *ctrlId, int isOk, const char *errMsg);
static int         CheckHl7ApiKeyHeader(const char *req);
static int         AutoProcessHl7PayloadInDB(sqlite3 *db, const char *raw, const char *ctrlId, const char *msgType, char *errOut, size_t errSz);
static void        ProcessMllpMessageDb(sqlite3 *db, SOCKET sock, const char *msg);
static void        ProcessMllpMessage(SOCKET sock, const char *msg);
static void        PollMllpServer(void);
static int         StartMllpServer(void);
static void        StopMllpServer(void);
static void        HandleApiHl7Inbound(SOCKET sock, const char *body);

/* ===== Function Implementations ===== */

static const char* FindHl7Segment(const char *msg, const char *segName) {
    size_t slen = strlen(segName);
    const char *p = msg;
    while (p && *p) {
        if (strncmp(p, segName, slen) == 0 && p[slen] == '|') return p;
        const char *nl = strpbrk(p, "\r\n");
        if (!nl) break;
        while (*nl == '\r' || *nl == '\n') nl++;
        p = nl;
    }
    return NULL;
}

static void ExtractHl7Field(const char *seg, int fieldIdx, char *out, size_t outSz) {
    out[0] = '\0';
    if (!seg || fieldIdx < 0) return;
    int cur = 0;
    const char *p = seg;
    while (*p && *p != '\r' && *p != '\n') {
        if (cur == fieldIdx) {
            size_t j = 0;
            while (*p && *p != '|' && *p != '\r' && *p != '\n' && j + 1 < outSz) out[j++] = *p++;
            out[j] = '\0';
            return;
        }
        if (*p == '|') cur++;
        p++;
    }
}

static void ExtractHl7Comp(const char *field, int compIdx, char *out, size_t outSz) {
    out[0] = '\0';
    if (!field || compIdx < 0) return;
    int cur = 0;
    const char *p = field;
    while (*p && *p != '|' && *p != '\r' && *p != '\n') {
        if (cur == compIdx) {
            size_t j = 0;
            while (*p && *p != '^' && *p != '|' && *p != '\r' && *p != '\n' && j + 1 < outSz) out[j++] = *p++;
            out[j] = '\0';
            return;
        }
        if (*p == '^') cur++;
        p++;
    }
}

static void SendMllpAck(SOCKET sock, const char *sendApp, const char *sendFac, const char *ctrlId, int isOk, const char *errMsg) {
    SYSTEMTIME stNow;
    GetLocalTime(&stNow);
    char ts[32];
    snprintf(ts, sizeof(ts), "%04d%02d%02d%02d%02d%02d",
             stNow.wYear, stNow.wMonth, stNow.wDay, stNow.wHour, stNow.wMinute, stNow.wSecond);

    char ack[1024];
    int len = snprintf(ack, sizeof(ack),
        "\x0B"
        "MSH|^~\\&|RIS|METRO_IMAGING|%s|%s|%s||ACK|ACK-%s|P|2.5.1\r"
        "MSA|%s|%s|%s\r"
        "\x1C\x0D",
        sendApp[0] ? sendApp : "EHR", sendFac[0] ? sendFac : "FAC", ts,
        ctrlId[0] ? ctrlId : "0",
        isOk ? "AA" : "AE", ctrlId[0] ? ctrlId : "0",
        isOk ? "Message processed" : (errMsg && errMsg[0] ? errMsg : "Processing error"));
    SendBufferCompletely(sock, ack, len);
}

static int CheckHl7ApiKeyHeader(const char *req) {
    const char *hdrEnd = strstr(req, "\r\n\r\n");
    const char *h = StrIStr(req, "\r\nX-HL7-API-Key:");
    if (!h || (hdrEnd && h > hdrEnd)) return 0;
    h += 16;
    while (*h == ' ' || *h == '\t') h++;
    char provided[128] = "";
    size_t j = 0;
    while (*h && *h != '\r' && *h != '\n' && j + 1 < sizeof(provided)) provided[j++] = *h++;
    provided[j] = '\0';
    TrimInPlace(provided);
    if (!provided[0]) return 0;

    char expected[128] = "";
    sqlite3_stmt *st = NULL;
    extern sqlite3 *g_db;
    if (g_db && sqlite3_prepare_v2(g_db, "SELECT setting_value FROM app_settings WHERE setting_key='hl7_inbound_api_key' LIMIT 1", -1, &st, 0) == SQLITE_OK) {
        if (sqlite3_step(st) == SQLITE_ROW) {
            const char *v = (const char*)sqlite3_column_text(st, 0);
            if (v) strncpy(expected, v, sizeof(expected) - 1);
        }
        sqlite3_finalize(st);
    }
    return (expected[0] && strcmp(provided, expected) == 0);
}

static int AutoProcessHl7PayloadInDB(sqlite3 *db, const char *raw, const char *ctrlId, const char *msgType, char *errOut, size_t errSz) {
    errOut[0] = '\0';
    const char *pidSeg = FindHl7Segment(raw, "PID");
    if (!pidSeg) { snprintf(errOut, errSz, "Missing PID segment"); return 0; }

    char pid3[128], pid5[128], pid7[32], pid8[16], pid13[64];
    char mrn[64], lastName[64], firstName[64], dob[16], sex[4], phone[64];
    ExtractHl7Field(pidSeg, 3,  pid3,  sizeof(pid3));
    ExtractHl7Field(pidSeg, 5,  pid5,  sizeof(pid5));
    ExtractHl7Field(pidSeg, 7,  pid7,  sizeof(pid7));
    ExtractHl7Field(pidSeg, 8,  pid8,  sizeof(pid8));
    ExtractHl7Field(pidSeg, 13, pid13, sizeof(pid13));

    ExtractHl7Comp(pid3, 0, mrn, sizeof(mrn));
    ExtractHl7Comp(pid5, 0, lastName, sizeof(lastName));
    ExtractHl7Comp(pid5, 1, firstName, sizeof(firstName));
    ExtractHl7Comp(pid13, 0, phone, sizeof(phone));
    TrimInPlace(mrn); TrimInPlace(lastName); TrimInPlace(firstName); TrimInPlace(phone);
    if (!mrn[0]) { snprintf(errOut, errSz, "Blank PID-3 MRN"); return 0; }
    if (!lastName[0]) strcpy(lastName, "Unknown");
    if (!firstName[0]) strcpy(firstName, "Unknown");
    if (!phone[0]) strcpy(phone, "000-000-0000");

    if (strlen(pid7) >= 8) snprintf(dob, sizeof(dob), "%.4s-%.2s-%.2s", pid7, pid7 + 4, pid7 + 6);
    else strcpy(dob, "1980-01-01");
    char sc = (char)(pid8[0] ? toupper((unsigned char)pid8[0]) : 'U');
    sex[0] = (sc == 'M' || sc == 'F' || sc == 'O' || sc == 'U') ? sc : 'U';
    sex[1] = '\0';

    sqlite3_stmt *st = NULL;

    if (strncmp(msgType, "ADT^A40", 7) == 0) {
        const char *mrgSeg = FindHl7Segment(raw, "MRG");
        if (!mrgSeg) { snprintf(errOut, errSz, "ADT^A40 missing MRG segment"); return 0; }
        char mrg1[128], retiredMrn[64];
        ExtractHl7Field(mrgSeg, 1, mrg1, sizeof(mrg1));
        ExtractHl7Comp(mrg1, 0, retiredMrn, sizeof(retiredMrn));
        TrimInPlace(retiredMrn);

        int survId = 0, retId = 0;
        if (sqlite3_prepare_v2(db, "SELECT patient_id FROM patients WHERE mrn=? LIMIT 1", -1, &st, 0) == SQLITE_OK) {
            sqlite3_bind_text(st, 1, mrn, -1, SQLITE_TRANSIENT);
            if (sqlite3_step(st) == SQLITE_ROW) survId = sqlite3_column_int(st, 0);
            sqlite3_finalize(st);
        }
        if (sqlite3_prepare_v2(db, "SELECT patient_id FROM patients WHERE mrn=? LIMIT 1", -1, &st, 0) == SQLITE_OK) {
            sqlite3_bind_text(st, 1, retiredMrn, -1, SQLITE_TRANSIENT);
            if (sqlite3_step(st) == SQLITE_ROW) retId = sqlite3_column_int(st, 0);
            sqlite3_finalize(st);
        }
        if (survId <= 0 || retId <= 0 || survId == retId) {
            snprintf(errOut, errSz, "Cannot resolve MRNs for merge (surv=%s, ret=%s)", mrn, retiredMrn);
            return 0;
        }

        static const char *const mergeTbls[] = {
            "imaging_orders", "billing_claim_headers", "front_desk_pos_collections",
            "clinical_followup_recalls", "correspondence_dispatch_queue",
            "patient_allergies", "patient_insurances", "hipaa_phi_access_logs", NULL
        };
        char sql[256];
        for (int i = 0; mergeTbls[i]; i++) {
            snprintf(sql, sizeof(sql), "UPDATE %s SET patient_id=%d WHERE patient_id=%d;", mergeTbls[i], survId, retId);
            sqlite3_exec(db, sql, 0, 0, 0);
        }
        snprintf(sql, sizeof(sql),
            "UPDATE patients SET is_merged=1, merged_into_patient_id=%d, patient_status='MERGED', is_active=0, updated_at=datetime('now') WHERE patient_id=%d;",
            survId, retId);
        sqlite3_exec(db, sql, 0, 0, 0);

        if (sqlite3_prepare_v2(db,
                "INSERT INTO patient_merge_history (surviving_patient_id, retired_patient_id, hl7_control_id, pacs_dicom_merge_queued) VALUES (?, ?, ?, 1);",
                -1, &st, 0) == SQLITE_OK) {
            sqlite3_bind_int(st,  1, survId);
            sqlite3_bind_int(st,  2, retId);
            sqlite3_bind_text(st, 3, ctrlId, -1, SQLITE_TRANSIENT);
            sqlite3_step(st);
            sqlite3_finalize(st);
        }
        return 1;
    }

    int patId = 0;
    if (sqlite3_prepare_v2(db, "SELECT patient_id FROM patients WHERE mrn=? LIMIT 1", -1, &st, 0) == SQLITE_OK) {
        sqlite3_bind_text(st, 1, mrn, -1, SQLITE_TRANSIENT);
        if (sqlite3_step(st) == SQLITE_ROW) patId = sqlite3_column_int(st, 0);
        sqlite3_finalize(st);
    }

    if (patId > 0) {
        if (sqlite3_prepare_v2(db,
                "UPDATE patients SET first_name=?, last_name=?, dob=?, biological_sex=?, phone_primary=?, updated_at=datetime('now') WHERE patient_id=?;",
                -1, &st, 0) == SQLITE_OK) {
            sqlite3_bind_text(st, 1, firstName, -1, SQLITE_TRANSIENT);
            sqlite3_bind_text(st, 2, lastName,  -1, SQLITE_TRANSIENT);
            sqlite3_bind_text(st, 3, dob,       -1, SQLITE_TRANSIENT);
            sqlite3_bind_text(st, 4, sex,       -1, SQLITE_TRANSIENT);
            sqlite3_bind_text(st, 5, phone,     -1, SQLITE_TRANSIENT);
            sqlite3_bind_int(st,  6, patId);
            sqlite3_step(st);
            sqlite3_finalize(st);
        }
    } else {
        if (sqlite3_prepare_v2(db,
                "INSERT INTO patients (mrn, first_name, last_name, dob, biological_sex, phone_primary) VALUES (?, ?, ?, ?, ?, ?);",
                -1, &st, 0) == SQLITE_OK) {
            sqlite3_bind_text(st, 1, mrn,       -1, SQLITE_TRANSIENT);
            sqlite3_bind_text(st, 2, firstName, -1, SQLITE_TRANSIENT);
            sqlite3_bind_text(st, 3, lastName,  -1, SQLITE_TRANSIENT);
            sqlite3_bind_text(st, 4, dob,       -1, SQLITE_TRANSIENT);
            sqlite3_bind_text(st, 5, sex,       -1, SQLITE_TRANSIENT);
            sqlite3_bind_text(st, 6, phone,     -1, SQLITE_TRANSIENT);
            if (sqlite3_step(st) == SQLITE_DONE) patId = (int)sqlite3_last_insert_rowid(db);
            sqlite3_finalize(st);
        }
    }
    if (patId <= 0) { snprintf(errOut, errSz, "Patient upsert failed: %s", sqlite3_errmsg(db)); return 0; }

    if (strncmp(msgType, "ORM^O01", 7) == 0) {
        const char *obrSeg = FindHl7Segment(raw, "OBR");
        const char *orcSeg = FindHl7Segment(raw, "ORC");
        if (!obrSeg) { snprintf(errOut, errSz, "ORM^O01 missing OBR segment"); return 0; }

        char fAcc[64] = "", fExam[64] = "", fInd[256] = "", acc[64] = "", examCode[64] = "", ind[256] = "";
        ExtractHl7Field(obrSeg, 3, fAcc, sizeof(fAcc));
        if (!fAcc[0]) ExtractHl7Field(obrSeg, 2, fAcc, sizeof(fAcc));
        if (!fAcc[0] && orcSeg) ExtractHl7Field(orcSeg, 2, fAcc, sizeof(fAcc));
        ExtractHl7Comp(fAcc, 0, acc, sizeof(acc));
        if (!acc[0]) snprintf(acc, sizeof(acc), "HL7-%lu", (unsigned long)GetTickCount());

        ExtractHl7Field(obrSeg, 4, fExam, sizeof(fExam));
        ExtractHl7Comp(fExam, 0, examCode, sizeof(examCode));
        ExtractHl7Field(obrSeg, 31, fInd, sizeof(fInd));
        if (!fInd[0]) ExtractHl7Field(obrSeg, 13, fInd, sizeof(fInd));
        ExtractHl7Comp(fInd, 0, ind, sizeof(ind));
        if (!ind[0]) strcpy(ind, "HL7 ORM^O01 inbound order");

        int examOk = 0, facId = 1, refId = 1;
        if (sqlite3_prepare_v2(db, "SELECT 1 FROM exam_catalog WHERE exam_code=? LIMIT 1", -1, &st, 0) == SQLITE_OK) {
            sqlite3_bind_text(st, 1, examCode, -1, SQLITE_TRANSIENT);
            if (sqlite3_step(st) == SQLITE_ROW) examOk = 1;
            sqlite3_finalize(st);
        }
        if (!examOk) { snprintf(errOut, errSz, "Unknown exam_code '%s' in OBR-4", examCode); return 0; }

        if (sqlite3_prepare_v2(db, "SELECT facility_id FROM facilities ORDER BY facility_id ASC LIMIT 1", -1, &st, 0) == SQLITE_OK) {
            if (sqlite3_step(st) == SQLITE_ROW) facId = sqlite3_column_int(st, 0);
            sqlite3_finalize(st);
        }
        if (sqlite3_prepare_v2(db, "SELECT user_id FROM staff_users WHERE is_active=1 ORDER BY user_id ASC LIMIT 1", -1, &st, 0) == SQLITE_OK) {
            if (sqlite3_step(st) == SQLITE_ROW) refId = sqlite3_column_int(st, 0);
            sqlite3_finalize(st);
        }

        int ordOk = 0;
        if (sqlite3_prepare_v2(db,
                "INSERT INTO imaging_orders (accession_number, facility_id, patient_id, referring_md_id, exam_code, clinical_indication, workflow_status) "
                "VALUES (?, ?, ?, ?, ?, ?, 'ORDERED');", -1, &st, 0) == SQLITE_OK) {
            sqlite3_bind_text(st, 1, acc,      -1, SQLITE_TRANSIENT);
            sqlite3_bind_int(st,  2, facId);
            sqlite3_bind_int(st,  3, patId);
            sqlite3_bind_int(st,  4, refId);
            sqlite3_bind_text(st, 5, examCode, -1, SQLITE_TRANSIENT);
            sqlite3_bind_text(st, 6, ind,      -1, SQLITE_TRANSIENT);
            if (sqlite3_step(st) == SQLITE_DONE) ordOk = 1;
            sqlite3_finalize(st);
        }
        if (!ordOk) { snprintf(errOut, errSz, "Order insert failed: %s", sqlite3_errmsg(db)); return 0; }
    }
    return 1;
}

static void ProcessMllpMessageDb(sqlite3 *db, SOCKET sock, const char *msg) {
    char sendApp[64] = "", sendFac[64] = "", msgType[64] = "", ctrlId[128] = "";
    ExtractHl7Field(msg, 2, sendApp, sizeof(sendApp));
    ExtractHl7Field(msg, 3, sendFac, sizeof(sendFac));
    ExtractHl7Field(msg, 8, msgType, sizeof(msgType));
    ExtractHl7Field(msg, 9, ctrlId,  sizeof(ctrlId));
    if (!sendApp[0]) strcpy(sendApp, "EXTERNAL_EHR");
    if (!sendFac[0]) strcpy(sendFac, "UNKNOWN_FAC");
    if (!msgType[0]) strcpy(msgType, "ADT^A08");
    if (!ctrlId[0])  snprintf(ctrlId, sizeof(ctrlId), "MLLP-%lu", (unsigned long)GetTickCount());

    sqlite3_stmt *st = NULL;
    int staged = 0;
    if (sqlite3_prepare_v2(db,
            "INSERT INTO hl7_inbound_staging (message_control_id, sending_application, sending_facility, message_type, raw_hl7_payload, processing_status) "
            "VALUES (?, ?, ?, ?, ?, 'RECEIVED');", -1, &st, 0) == SQLITE_OK) {
        sqlite3_bind_text(st, 1, ctrlId,  -1, SQLITE_TRANSIENT);
        sqlite3_bind_text(st, 2, sendApp, -1, SQLITE_TRANSIENT);
        sqlite3_bind_text(st, 3, sendFac, -1, SQLITE_TRANSIENT);
        sqlite3_bind_text(st, 4, msgType, -1, SQLITE_TRANSIENT);
        sqlite3_bind_text(st, 5, msg,     -1, SQLITE_TRANSIENT);
        if (sqlite3_step(st) == SQLITE_DONE) staged = 1;
        sqlite3_finalize(st);
    }
    if (!staged) {
        SendMllpAck(sock, sendApp, sendFac, ctrlId, 0, sqlite3_errmsg(db));
        return;
    }

    char errBuf[256] = "";
    int ok = AutoProcessHl7PayloadInDB(db, msg, ctrlId, msgType, errBuf, sizeof(errBuf));
    if (sqlite3_prepare_v2(db,
            "UPDATE hl7_inbound_staging SET processing_status=?, error_diagnostics=?, processed_at=datetime('now') WHERE message_control_id=?;",
            -1, &st, 0) == SQLITE_OK) {
        sqlite3_bind_text(st, 1, ok ? "PROCESSED" : "FAILED_QUARANTINE", -1, SQLITE_STATIC);
        if (ok) sqlite3_bind_null(st, 2); else sqlite3_bind_text(st, 2, errBuf, -1, SQLITE_TRANSIENT);
        sqlite3_bind_text(st, 3, ctrlId, -1, SQLITE_TRANSIENT);
        sqlite3_step(st);
        sqlite3_finalize(st);
    }

    char logBuf[256];
    snprintf(logBuf, sizeof(logBuf), "MLLP HL7 %s [%s]: %s", ctrlId, msgType, ok ? "PROCESSED" : errBuf);
    write_log(logBuf);
    SendMllpAck(sock, sendApp, sendFac, ctrlId, ok, errBuf);
}

/* Adapter matching ris.c's prototype: routes through the global db handle */
static void ProcessMllpMessage(SOCKET sock, const char *msg) {
    extern sqlite3 *g_db;
    ProcessMllpMessageDb(g_db, sock, msg);
}

static void PollMllpServer(void) {
    extern sqlite3 *g_db;
    sqlite3 *db = g_db;
    if (g_listenSocketMllp == INVALID_SOCKET) return;
    SOCKET s;
    while ((s = accept(g_listenSocketMllp, NULL, NULL)) != INVALID_SOCKET) {
        int slot = -1;
        for (int i = 0; i < MAX_MLLP_CLIENTS; i++) if (!g_mllpClients[i]) { slot = i; break; }
        if (slot < 0) { closesocket(s); continue; }
        SetNonBlocking(s);
        g_mllpClients[slot] = s;
        g_mllpLens[slot] = 0;
        if (!g_mllpBufs[slot]) g_mllpBufs[slot] = (char*)malloc(MLLP_BUF_SIZE);
    }

    for (int i = 0; i < MAX_MLLP_CLIENTS; i++) {
        if (!g_mllpClients[i] || !g_mllpBufs[i]) continue;
        int space = MLLP_BUF_SIZE - 1 - g_mllpLens[i];
        if (space <= 0) { closesocket(g_mllpClients[i]); g_mllpClients[i] = 0; g_mllpLens[i] = 0; continue; }

        int n = recv(g_mllpClients[i], g_mllpBufs[i] + g_mllpLens[i], space, 0);
        if (n > 0) {
            g_mllpLens[i] += n;
            g_mllpBufs[i][g_mllpLens[i]] = '\0';
            char *buf = g_mllpBufs[i];
            int len = g_mllpLens[i];
            int start = -1, end = -1;
            for (int k = 0; k < len; k++) {
                if ((unsigned char)buf[k] == 0x0B && start < 0) start = k + 1;
                if (start >= 0 && k + 1 < len && (unsigned char)buf[k] == 0x1C && (unsigned char)buf[k + 1] == 0x0D) {
                    end = k; break;
                }
            }
            if (start >= 0 && end > start) {
                buf[end] = '\0';
                ProcessMllpMessageDb(db, g_mllpClients[i], buf + start);
                int rem = len - (end + 2);
                if (rem > 0) memmove(buf, buf + end + 2, (size_t)rem);
                g_mllpLens[i] = rem > 0 ? rem : 0;
            }
        } else if (n == 0 || WSAGetLastError() != WSAEWOULDBLOCK) {
            closesocket(g_mllpClients[i]);
            g_mllpClients[i] = 0;
            g_mllpLens[i] = 0;
        }
    }
}

static int StartMllpServer(void) {
    struct sockaddr_in sin;
    memset(g_mllpClients, 0, sizeof(g_mllpClients));
    memset(g_mllpLens, 0, sizeof(g_mllpLens));
    g_listenSocketMllp = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (g_listenSocketMllp == INVALID_SOCKET) return 0;
    int opt = 1;
    setsockopt(g_listenSocketMllp, SOL_SOCKET, SO_REUSEADDR, (const char*)&opt, sizeof(opt));
    memset(&sin, 0, sizeof(sin));
    sin.sin_family = AF_INET;
    sin.sin_port = htons((u_short)g_MllpPort);
    sin.sin_addr.s_addr = htonl(INADDR_ANY);
    if (bind(g_listenSocketMllp, (struct sockaddr*)&sin, sizeof(sin)) == SOCKET_ERROR ||
        listen(g_listenSocketMllp, SOMAXCONN) == SOCKET_ERROR) {
        closesocket(g_listenSocketMllp);
        g_listenSocketMllp = INVALID_SOCKET;
        return 0;
    }
    SetNonBlocking(g_listenSocketMllp);
    return 1;
}

static void StopMllpServer(void) {
    for (int i = 0; i < MAX_MLLP_CLIENTS; i++) {
        if (g_mllpClients[i]) { closesocket(g_mllpClients[i]); g_mllpClients[i] = 0; }
        g_mllpLens[i] = 0;
    }
    if (g_listenSocketMllp != INVALID_SOCKET) {
        closesocket(g_listenSocketMllp);
        g_listenSocketMllp = INVALID_SOCKET;
    }
}

static void HandleApiHl7Inbound(SOCKET sock, const char *body) {
    extern sqlite3 *g_db;
    sqlite3 *db = g_db;
    if (!body || strncmp(body, "MSH|", 4) != 0) {
        const char *e = "{\"error\":\"Payload must begin with an HL7 MSH| segment\"}";
        SendHttpResponse(sock, "application/json", e, (int)strlen(e));
        return;
    }

    char sendApp[64] = "", sendFac[64] = "", msgType[64] = "", ctrlId[128] = "";
    ExtractHl7Field(body, 2, sendApp, sizeof(sendApp));
    ExtractHl7Field(body, 3, sendFac, sizeof(sendFac));
    ExtractHl7Field(body, 8, msgType, sizeof(msgType));
    ExtractHl7Field(body, 9, ctrlId,  sizeof(ctrlId));

    if (!sendApp[0]) strcpy(sendApp, "EXTERNAL_EHR");
    if (!sendFac[0]) strcpy(sendFac, "UNKNOWN_FAC");
    if (!msgType[0]) strcpy(msgType, "ADT^A08");
    if (!ctrlId[0])  snprintf(ctrlId, sizeof(ctrlId), "HL7-%lu", (unsigned long)GetTickCount());

    sqlite3_stmt *st = NULL;
    int ok = 0;
    const char *sql =
        "INSERT INTO hl7_inbound_staging "
        "(message_control_id, sending_application, sending_facility, message_type, raw_hl7_payload, processing_status) "
        "VALUES (?, ?, ?, ?, ?, 'RECEIVED')";
    if (sqlite3_prepare_v2(db, sql, -1, &st, 0) == SQLITE_OK) {
        sqlite3_bind_text(st, 1, ctrlId,  -1, SQLITE_TRANSIENT);
        sqlite3_bind_text(st, 2, sendApp, -1, SQLITE_TRANSIENT);
        sqlite3_bind_text(st, 3, sendFac, -1, SQLITE_TRANSIENT);
        sqlite3_bind_text(st, 4, msgType, -1, SQLITE_TRANSIENT);
        sqlite3_bind_text(st, 5, body,    -1, SQLITE_TRANSIENT);
        if (sqlite3_step(st) == SQLITE_DONE) ok = 1;
        sqlite3_finalize(st);
    }

    char resp[256];
    if (ok) snprintf(resp, sizeof(resp), "{\"status\":\"RECEIVED\",\"message_control_id\":\"%s\",\"message_type\":\"%s\"}", ctrlId, msgType);
    else    snprintf(resp, sizeof(resp), "{\"error\":\"%s\"}", sqlite3_errmsg(db));
    SendHttpResponse(sock, "application/json", resp, (int)strlen(resp));
}

#ifdef __cplusplus
}
#endif

#endif /* HL7_H */