import { BaseImporter } from '../base-importer.js';
import { parseMinorUnits } from '../../utils/currency.js';
import { parseMappedTimestamp } from '../../utils/custom-csv-mapper.js';

const preambleCache = new WeakMap();

function normalizeHeader(str) {
    return String(str ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[’‘`]/g, "'")
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Normalizes French Société Générale / RIB / IBAN account identifiers to the canonical
 * 11-character French "Numéro de compte" so exports with `="Guichet+Compte"` (16 chars)
 * and raw `Compte` (11 chars) resolve to the same account in SQLite.
 */
export function normalizeSgAccountNumber(raw) {
    if (raw === null || raw === undefined) return null;
    let s = String(raw).trim();
    if (!s) return null;

    // Strip Excel `="000..."` formula wrapper and surrounding quotes/spaces
    s = s.replace(/^=\s*"?/, '').replace(/"+$/g, '').replace(/^"+/, '').replace(/\s+/g, '').toUpperCase();
    if (!s) return null;

    // 27-char French IBAN: FRkk + Banque(5) + Guichet(5) + Compte(11) + Clé(2)
    const ibanMatch = /^FR\d{12}([A-Z0-9]{11})\d{2}$/.exec(s);
    if (ibanMatch) return ibanMatch[1];

    // 23-char French RIB: Banque(5) + Guichet(5) + Compte(11) + Clé(2)
    const rib23Match = /^\d{10}([A-Z0-9]{11})\d{2}$/.exec(s);
    if (rib23Match) return rib23Match[1];

    // 21-char Banque(5) + Guichet(5) + Compte(11)
    const rib21Match = /^\d{10}([A-Z0-9]{11})$/.exec(s);
    if (rib21Match) return rib21Match[1];

    // 16-char Guichet(5) + Compte(11)
    const guichet16Match = /^\d{5}([A-Z0-9]{11})$/.exec(s);
    if (guichet16Match) return guichet16Match[1];

    return s;
}

function parseSgPreamble(rows) {
    if (!rows || typeof rows !== 'object') return null;
    if (preambleCache.has(rows)) return preambleCache.get(rows);

    const preambleRows = Array.isArray(rows.preambleRows) ? rows.preambleRows : [];
    let parsed = null;

    for (const pre of preambleRows) {
        if (!Array.isArray(pre) || pre.length < 5) continue;
        const accountNumber = normalizeSgAccountNumber(pre[0]);
        const balCell = String(pre[5] ?? pre[pre.length - 1] ?? '').trim();
        const dateCell = String(pre[4] ?? pre[pre.length - 2] ?? '').trim();

        const balMatch = /^([+-]?\d[\d\s\u00A0\u202F.,]*?)\s*([A-Z]{3})?$/i.exec(balCell);
        if (!balMatch) continue;

        const currency = (balMatch[2] || 'EUR').toUpperCase();
        const numericStr = balMatch[1].replace(/[\s\u00A0\u202F]/g, '');
        const closingBalanceCents = parseMinorUnits(numericStr, currency);
        const balanceTimestamp = parseMappedTimestamp(dateCell, { dateOrder: 'dmy' });

        if (closingBalanceCents !== null) {
            parsed = {
                accountNumber,
                currency,
                balanceTimestamp: Number.isNaN(balanceTimestamp) ? null : balanceTimestamp,
                closingBalanceCents
            };
            break;
        }
    }

    preambleCache.set(rows, parsed);
    return parsed;
}

function buildRowFieldAccessor(row) {
    const map = new Map();
    for (const key of Object.keys(row)) {
        map.set(normalizeHeader(key), row[key]);
    }
    return (candidates) => {
        for (const c of candidates) {
            if (map.has(c)) return map.get(c);
        }
        for (const [k, v] of map.entries()) {
            if (candidates.some(c => k.startsWith(c))) return v;
        }
        return undefined;
    };
}

function inferSgCategory(libelle, detail) {
    const probe = String(detail || libelle || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toUpperCase()
        .trim();

    if (/^(?:\d+\s+)?CARTE\b/.test(probe)) return 'Card';
    if (/^(?:\d+\s+)?RETRAIT\s+DAB\b/.test(probe)) return 'ATM';
    if (/^(?:\d+\s+)?VIR(?:EMENT)?\b/.test(probe)) return 'Transfer';
    if (/^(?:\d+\s+)?(?:PRELEVEMENT|PRLV)\b/.test(probe)) return 'Direct Debit';
    if (/^(?:\d+\s+)?(?:CHEQUE|CHQ|REM(?:ISE)?\s+CHQ)\b/.test(probe)) return 'Check';
    if (/^(?:COTISATION|COMMISSION|FRAIS|AGIOS|INTERETS\s+DEBITEURS)\b/.test(probe)) return 'Bank Fee';
    return null;
}

export class SgImporter extends BaseImporter {
    static get source() {
        return 'sg';
    }

    static getTable() {
        return 'transactions';
    }

    static detect(rows, context = {}) {
        if (context?.isJson || context?.isIcs) return false;
        if (!rows || !Array.isArray(rows) || rows.length === 0) return false;
        const first = rows[0];
        if (!first || typeof first !== 'object') return false;

        const normKeys = Object.keys(first).map(normalizeHeader);
        const hasDateOp = normKeys.some(k => k === "date de l'operation" || k === 'date operation');
        const hasGenericDateWithSgDetail = normKeys.includes('date') && normKeys.includes("detail de l'ecriture");
        const hasLibelle = normKeys.includes('libelle');
        const hasDetailOrMontant = normKeys.some(
            k => k === "detail de l'ecriture" || k.startsWith("montant de l'operation") || k.startsWith('montant(')
        );

        return (hasDateOp || hasGenericDateWithSgDetail) && hasLibelle && hasDetailOrMontant;
    }

    static detectConfidence(rows, context = {}) {
        return this.detect(rows, context) ? 96 : 0;
    }

    static mapRow(row, context = {}) {
        if (!row || typeof row !== 'object') return null;

        const getField = buildRowFieldAccessor(row);
        const rawDate = getField(["date de l'operation", 'date operation', 'date']);
        const dateStr = rawDate !== undefined && rawDate !== null ? String(rawDate).trim() : '';
        const rawMontant = getField(["montant de l'operation", 'montant(', 'montant']);
        const montantStr = rawMontant !== undefined && rawMontant !== null ? String(rawMontant).trim() : '';
        const libelle = String(getField(['libelle']) ?? '').trim().replace(/\s+/g, ' ');
        const detail = String(getField(["detail de l'ecriture", 'detail']) ?? '').trim().replace(/\s+/g, ' ');

        // Completely blank grid rows are skipped silently
        if (!dateStr && !montantStr && !libelle && !detail) {
            return null;
        }
        if (!dateStr) {
            throw new Error(`Missing transaction date (${detail || libelle || 'empty row'})`);
        }

        const timestamp = parseMappedTimestamp(dateStr, { dateOrder: 'dmy' });
        if (Number.isNaN(timestamp)) {
            throw new Error(`Invalid transaction date "${dateStr}" (${detail || libelle || 'SG row'})`);
        }

        const preamble = context?.rows ? parseSgPreamble(context.rows) : null;
        const rawDevise = getField(['devise', 'currency']);
        const currency = (String(rawDevise ?? '').trim() || preamble?.currency || 'EUR').toUpperCase();

        const amountCents = parseMinorUnits(montantStr, currency);
        if (amountCents === null) {
            const labelHint = detail || libelle;
            throw new Error(
                `Missing or invalid transaction amount ${montantStr ? `"${montantStr}"` : '(empty)'} (Date: "${dateStr}"${labelHint ? `, Description: "${labelHint}"` : ''})`
            );
        }

        const description = detail || libelle;
        if (!description) return null;

        const explicitCat = String(getField(['categorie', 'category']) ?? '').trim();
        const category = explicitCat || inferSgCategory(libelle, detail);

        const rawNote = String(getField(['note', 'notes', 'commentaire']) ?? '').trim();
        const accountNumber = preamble?.accountNumber || normalizeSgAccountNumber(getField(['numero de compte', 'compte'])) || null;

        const account = accountNumber
            ? `Société Générale (${accountNumber})`
            : 'Société Générale';

        const data = {
            timestamp,
            account,
            description,
            amount_cents: amountCents,
            currency,
            category,
            status: null,
            transaction_id: null
        };
        if (rawNote) {
            data.note = rawNote;
        }

        return {
            table: 'transactions',
            data
        };
    }

    static postProcess(itemsByTable, context = {}) {
        const txs = itemsByTable['transactions'];
        const preamble = context?.rows ? parseSgPreamble(context.rows) : null;
        if (!preamble || preamble.closingBalanceCents === null || !Array.isArray(txs) || txs.length === 0) {
            return itemsByTable;
        }

        const isNewestFirst = txs[0].timestamp >= txs[txs.length - 1].timestamp;
        let running = preamble.closingBalanceCents;
        if (isNewestFirst) {
            for (let i = 0; i < txs.length; i++) {
                txs[i]._balance_cents = running;
                running -= txs[i].amount_cents;
            }
        } else {
            for (let i = txs.length - 1; i >= 0; i--) {
                txs[i]._balance_cents = running;
                running -= txs[i].amount_cents;
            }
        }

        let maxTxTimestamp = -Infinity;
        for (const tx of txs) {
            if (tx.timestamp > maxTxTimestamp) maxTxTimestamp = tx.timestamp;
        }

        // If the statement's official balance date is newer than the last transaction date,
        // emit a closing balance snapshot on that as-of date as well.
        if (preamble.balanceTimestamp !== null && preamble.balanceTimestamp > maxTxTimestamp) {
            if (!itemsByTable['balances']) {
                itemsByTable['balances'] = [];
            }
            const account = preamble.accountNumber
                ? `Société Générale (${preamble.accountNumber})`
                : (txs[0]?.account || 'Société Générale');
            itemsByTable['balances'].push({
                timestamp: preamble.balanceTimestamp,
                account,
                balance_cents: preamble.closingBalanceCents,
                currency: preamble.currency || 'EUR',
                source: 'sg'
            });
        }

        return itemsByTable;
    }
}
