import { BaseImporter } from '../base-importer.js';
import { parseMinorUnits } from '../../utils/currency.js';
import { parseFlexibleTimestamp } from '../../utils/date-parser.js';

const AMAZON_SENTINEL_RE = /^(?:not available|not applicable|n\/a|unknown)$/i;
const ASIN_PLACEHOLDER_SUFFIX_RE = /\s*\[product name associated with asin\]\s*$/i;

function cleanAmazonField(raw, { rejectAsinless = false, allowUnknown = false } = {}) {
    if (raw === undefined || raw === null) return null;
    const trimmed = String(raw).trim();
    if (!trimmed) return null;
    if (!allowUnknown && AMAZON_SENTINEL_RE.test(trimmed)) return null;
    if (allowUnknown && /^(?:not available|not applicable|n\/a)$/i.test(trimmed)) return null;
    if (rejectAsinless && /^_asinless_$/i.test(trimmed)) return null;
    return trimmed;
}

export function normalizeAmazonWebsite(raw) {
    const cleaned = cleanAmazonField(raw);
    if (!cleaned) return null;
    const stripped = cleaned
        .replace(/^https?:\/\//i, '')
        .replace(/^www\./i, '')
        .replace(/\/+$/, '');
    if (!stripped) return null;
    if (/^amazon\./i.test(stripped)) {
        return `Amazon.${stripped.slice(7).toLowerCase()}`;
    }
    if (/^audible\./i.test(stripped)) {
        return `Audible.${stripped.slice(8).toLowerCase()}`;
    }
    return stripped;
}

function isRetailOrderRow(first) {
    if (!first || typeof first !== 'object') return false;
    return (
        'Order ID' in first &&
        'Order Date' in first &&
        'ASIN' in first &&
        'Product Name' in first &&
        ('Total Amount' in first || 'Total Owed' in first) &&
        ('Unit Price' in first || 'Original Quantity' in first || 'Quantity' in first)
    );
}

function isDigitalOrderRow(first) {
    if (!first || typeof first !== 'object') return false;
    return (
        'Order ID' in first &&
        'Order Date' in first &&
        'ASIN' in first &&
        'Product Name' in first &&
        'Digital Order Item ID' in first &&
        ('Component Type' in first || 'Transaction Amount' in first)
    );
}

function inferDigitalCategory({ productName, website, seller, subscriptionType }) {
    if (
        (subscriptionType && /subscription/i.test(subscriptionType)) ||
        /\b(?:membership(?:\s+fee)?|subscription|audible\s+premium)\b/i.test(productName)
    ) {
        return 'Subscription';
    }
    if (
        (website && /audible/i.test(website)) ||
        (seller && /audible/i.test(seller)) ||
        /\baudiobook\b/i.test(productName)
    ) {
        return 'Audiobook';
    }
    return 'Digital Content';
}

export class AmazonImporter extends BaseImporter {
    static get source() {
        return 'amazon';
    }

    static getTable() {
        return 'orders';
    }

    static detect(rows, context = {}) {
        if (context?.isJson || context?.isIcs) return false;
        if (!Array.isArray(rows) || rows.length === 0) return false;
        const first = rows[0];
        return isRetailOrderRow(first) || isDigitalOrderRow(first);
    }

    static detectConfidence(rows, context = {}) {
        return this.detect(rows, context) ? 98 : 0;
    }

    static isBenignEmptyStream(context = {}) {
        if (context?.isJson || context?.isIcs) return false;
        const rows = context?.rows;
        return Array.isArray(rows) && rows.length > 0 && this.detect(rows, context);
    }

    static mapRow(row) {
        if (!row || typeof row !== 'object') return null;

        if (isDigitalOrderRow(row)) {
            return this._mapDigitalRow(row);
        }
        if (isRetailOrderRow(row)) {
            return this._mapRetailRow(row);
        }
        return null;
    }

    static _mapRetailRow(row) {
        const orderStatus = cleanAmazonField(row['Order Status'], { allowUnknown: true });
        if (orderStatus && /^cancel/i.test(orderStatus)) {
            return null;
        }

        const rawQty = cleanAmazonField(row['Original Quantity'] ?? row['Quantity']);
        if (rawQty === null) return null;
        const qtyNum = Number(rawQty.replace(/,/g, ''));
        if (!Number.isFinite(qtyNum) || qtyNum <= 0) {
            return null;
        }
        const quantity = Math.round(qtyNum);

        const rawOrderDate = cleanAmazonField(row['Order Date']);
        if (!rawOrderDate) return null;
        const timestamp = parseFlexibleTimestamp(rawOrderDate);
        if (Number.isNaN(timestamp)) return null;

        const rawProduct = cleanAmazonField(row['Product Name'], { allowUnknown: true });
        const productName = rawProduct
            ? rawProduct.replace(ASIN_PLACEHOLDER_SUFFIX_RE, '').replace(/\s+/g, ' ').trim()
            : '';
        if (!productName) return null;

        const rawShipDate = cleanAmazonField(row['Ship Date']);
        const parsedShipTs = rawShipDate ? parseFlexibleTimestamp(rawShipDate) : NaN;
        const shipTimestamp = Number.isNaN(parsedShipTs) ? null : parsedShipTs;

        const currency = (cleanAmazonField(row['Currency']) || 'USD').toUpperCase();
        const unitPriceCents = parseMinorUnits(cleanAmazonField(row['Unit Price']), currency);
        const unitTaxCents = parseMinorUnits(cleanAmazonField(row['Unit Price Tax']), currency);
        const taxCents = unitTaxCents !== null ? unitTaxCents * quantity : null;
        const shippingCents = parseMinorUnits(cleanAmazonField(row['Shipping Charge']), currency);

        const rawDiscount = cleanAmazonField(row['Total Discounts']);
        let discountCents = null;
        if (rawDiscount !== null) {
            const parsedDisc = parseMinorUnits(rawDiscount.replace(/^'+|'+$/g, ''), currency);
            if (parsedDisc !== null) {
                discountCents = parsedDisc > 0 ? -parsedDisc : parsedDisc;
            }
        }

        let totalAmountCents = parseMinorUnits(
            cleanAmazonField(row['Total Amount'] ?? row['Total Owed']),
            currency
        );
        if (totalAmountCents === null) {
            if (unitPriceCents === null) return null;
            totalAmountCents =
                unitPriceCents * quantity +
                (taxCents ?? 0) +
                (shippingCents ?? 0) +
                (discountCents ?? 0);
        }

        const orderId = cleanAmazonField(row['Order ID']);
        const asin = cleanAmazonField(row['ASIN'], { rejectAsinless: true });
        const category = cleanAmazonField(row['Department'] ?? row['Category']);
        const website = normalizeAmazonWebsite(row['Website']);
        const condition = cleanAmazonField(row['Product Condition']);
        const note = cleanAmazonField(row['Note'] ?? row['Notes'], { allowUnknown: true });

        const data = {
            timestamp,
            ship_timestamp: shipTimestamp,
            order_id: orderId,
            item_id: null,
            product_name: productName,
            asin,
            category,
            quantity,
            unit_price_cents: unitPriceCents,
            tax_cents: taxCents,
            shipping_cents: shippingCents,
            discount_cents: discountCents,
            total_amount_cents: totalAmountCents,
            currency,
            website,
            condition,
            order_type: 'retail',
            status: orderStatus
        };
        if (note) {
            data.note = note;
        }

        return {
            table: 'orders',
            data
        };
    }

    static _mapDigitalRow(row) {
        const orderStatus = cleanAmazonField(row['Order Status'], { allowUnknown: true });
        if (orderStatus && /^(?:cancel|fail|declin)/i.test(orderStatus)) {
            return null;
        }

        const rawOrderDate = cleanAmazonField(row['Order Date']);
        if (!rawOrderDate) return null;
        const timestamp = parseFlexibleTimestamp(rawOrderDate);
        if (Number.isNaN(timestamp)) return null;

        const rawProduct = cleanAmazonField(row['Product Name'], { allowUnknown: true });
        const productName = rawProduct
            ? rawProduct.replace(ASIN_PLACEHOLDER_SUFFIX_RE, '').replace(/\s+/g, ' ').trim()
            : '';
        if (!productName) return null;

        const rawQty = cleanAmazonField(row['Quantity Ordered'] ?? row['Original Quantity']);
        const qtyNum = rawQty !== null ? Number(rawQty.replace(/,/g, '')) : 1;
        if (!Number.isFinite(qtyNum) || qtyNum <= 0) {
            return null;
        }
        const quantity = Math.round(qtyNum);

        const currency = (
            cleanAmazonField(row['Base Currency Code'] ?? row['Price Currency Code'] ?? row['Base Currency']) ||
            'USD'
        ).toUpperCase();

        const txAmountCents = parseMinorUnits(cleanAmazonField(row['Transaction Amount']), currency);
        if (txAmountCents === null) return null;

        const listedPriceCents = parseMinorUnits(
            cleanAmazonField(row['Price'] ?? row['List Price Amount']),
            currency
        );

        const rawShipDate = cleanAmazonField(row['Fulfilled Date'] ?? row['Delivery Date']);
        const parsedShipTs = rawShipDate ? parseFlexibleTimestamp(rawShipDate) : NaN;
        const shipTimestamp = Number.isNaN(parsedShipTs) ? null : parsedShipTs;

        const itemId = cleanAmazonField(row['Digital Order Item ID']);
        const orderId = cleanAmazonField(row['Order ID']);
        const asin = cleanAmazonField(row['ASIN'], { rejectAsinless: true });
        const website = normalizeAmazonWebsite(row['Marketplace'] ?? row['Shopping Marketplace ID']);
        const seller = cleanAmazonField(row['Seller of Record']);
        const subscriptionType = cleanAmazonField(row['Subscription Order Type']);
        const componentType = cleanAmazonField(row['Component Type']) || 'Price Amount';
        const offerType = cleanAmazonField(row['Offer Type Code']) || '';
        const category = inferDigitalCategory({
            productName,
            website,
            seller,
            subscriptionType
        });

        return {
            table: 'orders',
            data: {
                _isDigitalComponent: true,
                _componentType: componentType,
                _offerType: offerType,
                _txAmountCents: txAmountCents,
                _listedPriceCents: listedPriceCents,
                timestamp,
                ship_timestamp: shipTimestamp,
                order_id: orderId,
                item_id: itemId,
                product_name: productName,
                asin,
                category,
                quantity,
                currency,
                website,
                condition: null,
                order_type: 'digital',
                status: orderStatus
            }
        };
    }

    static postProcess(itemsByTable) {
        const orderItems = itemsByTable?.orders;
        if (!Array.isArray(orderItems) || orderItems.length === 0) {
            return itemsByTable;
        }

        const hasDigital = orderItems.some(item => item && item._isDigitalComponent);
        if (!hasDigital) {
            return itemsByTable;
        }

        const merged = [];
        const digitalGroups = new Map();

        for (const item of orderItems) {
            if (!item || !item._isDigitalComponent) {
                merged.push(item);
                continue;
            }

            const key = item.item_id || `${item.order_id || ''}|${item.asin || ''}|${item.timestamp}|${item.product_name}`;
            let group = digitalGroups.get(key);
            if (!group) {
                group = {
                    base: item,
                    totalCents: 0,
                    taxCents: 0,
                    discountCents: 0,
                    grossPriceCents: 0
                };
                digitalGroups.set(key, group);
                merged.push(group);
            }

            const amt = item._txAmountCents || 0;
            group.totalCents += amt;

            if (/^tax$/i.test(item._componentType)) {
                group.taxCents += amt;
            } else if (amt < 0 || /^promotion$/i.test(item._offerType)) {
                group.discountCents += amt;
            } else {
                group.grossPriceCents += amt;
            }
        }

        const finalized = merged.map(entry => {
            if (!entry || !entry.base) return entry;
            const { base, totalCents, taxCents, discountCents, grossPriceCents } = entry;
            const unitPriceCents = base._listedPriceCents !== null
                ? base._listedPriceCents
                : Math.round(grossPriceCents / Math.max(1, base.quantity || 1));

            const out = {
                timestamp: base.timestamp,
                ship_timestamp: base.ship_timestamp,
                order_id: base.order_id,
                item_id: base.item_id,
                product_name: base.product_name,
                asin: base.asin,
                category: base.category,
                quantity: base.quantity,
                unit_price_cents: unitPriceCents,
                tax_cents: taxCents,
                shipping_cents: 0,
                discount_cents: discountCents,
                total_amount_cents: totalCents,
                currency: base.currency,
                website: base.website,
                condition: null,
                order_type: 'digital',
                status: base.status,
                source: base.source
            };
            if (base.note) {
                out.note = base.note;
            }
            return out;
        });

        return {
            ...itemsByTable,
            orders: finalized
        };
    }
}
