import { describe, it } from 'node:test';
import assert from 'node:assert';
import { AmazonImporter, normalizeAmazonWebsite } from './amazon.js';

describe('AmazonImporter', () => {
    it('detects Retail Order History and Digital Content Orders CSV rows with high confidence and rejects unrelated tables', () => {
        const retailRows = [{
            'ASIN': 'B000WLGLBO',
            'Currency': 'USD',
            'Department': 'Grocery',
            'Order Date': '2025-07-12T05:11:35Z',
            'Order ID': '114-8659580-2492260',
            'Order Status': 'Closed',
            'Original Quantity': '1',
            'Product Condition': 'New',
            'Product Name': 'Bonne Maman Preserves, Wild Blueberry, 13 Oz',
            'Ship Date': '2025-07-14T11:51:36Z',
            'Shipping Charge': '0',
            'Total Amount': '3.99',
            'Total Discounts': '0',
            'Unit Price': '3.99',
            'Unit Price Tax': '0',
            'Website': 'Amazon.com'
        }];

        const digitalRows = [{
            'ASIN': 'B073XBG38V',
            'Base Currency Code': 'USD',
            'Component Type': 'Price Amount',
            'Digital Order Item ID': 'DOI_PRIME_2025',
            'Fulfilled Date': '2025-10-05T02:20:00Z',
            'Marketplace': 'www.amazon.com',
            'Offer Type Code': 'Not Applicable',
            'Order Date': '2025-10-05T02:20:00Z',
            'Order ID': 'D01-6880130-3814616',
            'Order Status': 'SUCCESS',
            'Price': '139.0',
            'Product Name': 'Prime Membership Fee',
            'Quantity Ordered': '1',
            'Seller of Record': 'Amazon.com Services LLC',
            'Subscription Order Type': 'Subscription_Renewal',
            'Transaction Amount': '139.0'
        }];

        assert.strictEqual(AmazonImporter.source, 'amazon');
        assert.strictEqual(AmazonImporter.getTable(), 'orders');
        assert.strictEqual(AmazonImporter.detect(retailRows), true);
        assert.strictEqual(AmazonImporter.detectConfidence(retailRows), 98);
        assert.strictEqual(AmazonImporter.detect(digitalRows), true);
        assert.strictEqual(AmazonImporter.detectConfidence(digitalRows), 98);

        // Reject JSON, ICS, and bank statements
        assert.strictEqual(AmazonImporter.detect(retailRows, { isJson: true }), false);
        assert.strictEqual(AmazonImporter.detect(retailRows, { isIcs: true }), false);
        assert.strictEqual(AmazonImporter.detect([{ Date: '2025-01-01', Description: 'Amazon', Amount: '19.99' }]), false);
        assert.strictEqual(AmazonImporter.detect([]), false);
    });

    it('normalizes Amazon and Audible marketplace hostnames cleanly', () => {
        assert.strictEqual(normalizeAmazonWebsite('www.amazon.com'), 'Amazon.com');
        assert.strictEqual(normalizeAmazonWebsite('https://www.amazon.fr/'), 'Amazon.fr');
        assert.strictEqual(normalizeAmazonWebsite('Amazon.de'), 'Amazon.de');
        assert.strictEqual(normalizeAmazonWebsite('www.audible.com'), 'Audible.com');
        assert.strictEqual(normalizeAmazonWebsite('wholefoods.com'), 'wholefoods.com');
        assert.strictEqual(normalizeAmazonWebsite('PrimeNow-US'), 'PrimeNow-US');
        assert.strictEqual(normalizeAmazonWebsite('Not Applicable'), null);
    });

    it('maps multi-quantity retail rows, Excel-quoted negative discounts, thousands commas, EUR orders, and _ASINLESS_ items', () => {
        const discountedMulti = AmazonImporter.mapRow({
            'ASIN': 'B0BTL8B72D',
            'Currency': 'USD',
            'Department': 'Tools & Home Improvement',
            'Order Date': '2025-04-18T04:46:36Z',
            'Order ID': '114-1234567-8901234',
            'Order Status': 'Closed',
            'Original Quantity': '3',
            'Product Condition': 'New',
            'Product Name': 'Purell Advanced Hand Sanitizer 8 oz',
            'Ship Date': '2025-04-18T13:37:08.323Z',
            'Shipping Charge': '0',
            'Total Amount': '7.77',
            'Total Discounts': "'-1.8'",
            'Unit Price': '2.99',
            'Unit Price Tax': '0.2',
            'Website': 'Amazon.com'
        });

        assert.ok(discountedMulti);
        assert.strictEqual(discountedMulti.table, 'orders');
        assert.strictEqual(discountedMulti.data.timestamp, Date.UTC(2025, 3, 18, 4, 46, 36));
        assert.strictEqual(discountedMulti.data.ship_timestamp, Date.UTC(2025, 3, 18, 13, 37, 8, 323));
        assert.strictEqual(discountedMulti.data.quantity, 3);
        assert.strictEqual(discountedMulti.data.unit_price_cents, 299);
        assert.strictEqual(discountedMulti.data.tax_cents, 60); // 0.20 * 3 = 60 cents
        assert.strictEqual(discountedMulti.data.discount_cents, -180);
        assert.strictEqual(discountedMulti.data.shipping_cents, 0);
        assert.strictEqual(discountedMulti.data.total_amount_cents, 777);
        assert.strictEqual(discountedMulti.data.order_type, 'retail');

        // High-value item with thousands comma + EUR + _ASINLESS_ + missing department/ship date
        const highValueEur = AmazonImporter.mapRow({
            'ASIN': '_ASINLESS_',
            'Currency': 'EUR',
            'Department': 'Not Available',
            'Order Date': '2025-08-09T10:12:05Z',
            'Order ID': '403-2258583-9725163',
            'Order Status': 'Authorized',
            'Quantity': '1',
            'Product Condition': 'Not Available',
            'Product Name': 'Organic Cheese Tortellini [Product name associated with ASIN]',
            'Ship Date': 'Not Available',
            'Shipping Charge': '11',
            'Total Owed': '1,635.78',
            'Total Discounts': '0',
            'Unit Price': '1,499',
            'Unit Price Tax': '125.78',
            'Website': 'Amazon.fr'
        });

        assert.ok(highValueEur);
        assert.strictEqual(highValueEur.data.asin, null);
        assert.strictEqual(highValueEur.data.category, null);
        assert.strictEqual(highValueEur.data.condition, null);
        assert.strictEqual(highValueEur.data.ship_timestamp, null);
        assert.strictEqual(highValueEur.data.product_name, 'Organic Cheese Tortellini');
        assert.strictEqual(highValueEur.data.unit_price_cents, 149900);
        assert.strictEqual(highValueEur.data.tax_cents, 12578);
        assert.strictEqual(highValueEur.data.shipping_cents, 1100);
        assert.strictEqual(highValueEur.data.total_amount_cents, 163578);
        assert.strictEqual(highValueEur.data.currency, 'EUR');
        assert.strictEqual(highValueEur.data.website, 'Amazon.fr');
    });

    it('skips cancelled orders, zero-quantity substitution placeholders, and malformed dates', () => {
        // Cancelled order (even with non-zero Total Amount)
        assert.strictEqual(AmazonImporter.mapRow({
            'ASIN': 'B00GJO57WM',
            'Order Date': '2025-06-06T09:16:42Z',
            'Order ID': '302-8995372-6767558',
            'Order Status': 'Cancelled',
            'Original Quantity': '1',
            'Product Name': 'Cancelled Phone',
            'Total Amount': '389.99',
            'Unit Price': '389.99',
            'Website': 'Amazon.de'
        }), null);

        // Whole Foods 0-quantity substitution ghost row
        assert.strictEqual(AmazonImporter.mapRow({
            'ASIN': 'B07F4HRVJK',
            'Order Date': '2025-04-18T04:46:36Z',
            'Order ID': '112-0739728-2315402',
            'Order Status': 'Closed',
            'Original Quantity': '0',
            'Product Name': 'Large paper bag fee',
            'Total Amount': '0',
            'Unit Price': '0.1',
            'Website': 'wholefoods.com'
        }), null);

        // Malformed date
        assert.strictEqual(AmazonImporter.mapRow({
            'ASIN': 'B0001',
            'Order Date': 'not-a-date',
            'Order ID': '111-111',
            'Order Status': 'Closed',
            'Original Quantity': '1',
            'Product Name': 'Item',
            'Total Amount': '10.00',
            'Unit Price': '10.00',
            'Website': 'Amazon.com'
        }), null);
    });

    it('coalesces split Digital Content Orders component rows (Price Amount, Tax, and Promotion credits) per Digital Order Item ID', () => {
        const rawComponents = [
            // Prime Membership Fee: $139.00 + $12.68 tax = $151.68
            {
                'ASIN': 'B073XBG38V',
                'Base Currency Code': 'USD',
                'Component Type': 'Price Amount',
                'Digital Order Item ID': 'DOI_PRIME',
                'Fulfilled Date': '2025-10-05T02:20:00Z',
                'Marketplace': 'www.amazon.com',
                'Offer Type Code': 'Not Applicable',
                'Order Date': '2025-10-05T02:20:00Z',
                'Order ID': 'D01-6880130-3814616',
                'Order Status': 'SUCCESS',
                'Price': '139.0',
                'Product Name': 'Prime Membership Fee',
                'Quantity Ordered': '1',
                'Seller of Record': 'Amazon.com Services LLC',
                'Subscription Order Type': 'Subscription_Renewal',
                'Transaction Amount': '139.0'
            },
            {
                'ASIN': 'B073XBG38V',
                'Base Currency Code': 'USD',
                'Component Type': 'Tax',
                'Digital Order Item ID': 'DOI_PRIME',
                'Fulfilled Date': '2025-10-05T02:20:00Z',
                'Marketplace': 'www.amazon.com',
                'Offer Type Code': 'Not Applicable',
                'Order Date': '2025-10-05T02:20:00Z',
                'Order ID': 'D01-6880130-3814616',
                'Order Status': 'SUCCESS',
                'Price': '139.0',
                'Product Name': 'Prime Membership Fee',
                'Quantity Ordered': '1',
                'Seller of Record': 'Amazon.com Services LLC',
                'Subscription Order Type': 'Subscription_Renewal',
                'Transaction Amount': '12.68'
            },
            // Audible credit purchase: $29.95 price - $29.95 promotion + $0 tax = $0.00
            {
                'ASIN': 'B08G9PRS1K',
                'Base Currency Code': 'USD',
                'Component Type': 'Price Amount',
                'Digital Order Item ID': 'DOI_AUDIBLE',
                'Fulfilled Date': '2025-07-12T19:15:00Z',
                'Marketplace': 'www.audible.com',
                'Offer Type Code': 'Not Applicable',
                'Order Date': '2025-07-12T19:15:00Z',
                'Order ID': 'D01-0499540-2400254',
                'Order Status': 'SUCCESS',
                'Price': '29.95',
                'Product Name': 'Project Hail Mary',
                'Quantity Ordered': '1',
                'Seller of Record': 'Audible',
                'Subscription Order Type': 'Not Applicable',
                'Transaction Amount': '29.95'
            },
            {
                'ASIN': 'B08G9PRS1K',
                'Base Currency Code': 'USD',
                'Component Type': 'Price Amount',
                'Digital Order Item ID': 'DOI_AUDIBLE',
                'Fulfilled Date': '2025-07-12T19:15:00Z',
                'Marketplace': 'www.audible.com',
                'Offer Type Code': 'Promotion',
                'Order Date': '2025-07-12T19:15:00Z',
                'Order ID': 'D01-0499540-2400254',
                'Order Status': 'SUCCESS',
                'Price': '29.95',
                'Product Name': 'Project Hail Mary',
                'Quantity Ordered': '1',
                'Seller of Record': 'Audible',
                'Subscription Order Type': 'Not Applicable',
                'Transaction Amount': '-29.95'
            },
            {
                'ASIN': 'B08G9PRS1K',
                'Base Currency Code': 'USD',
                'Component Type': 'Tax',
                'Digital Order Item ID': 'DOI_AUDIBLE',
                'Fulfilled Date': '2025-07-12T19:15:00Z',
                'Marketplace': 'www.audible.com',
                'Offer Type Code': 'Not Applicable',
                'Order Date': '2025-07-12T19:15:00Z',
                'Order ID': 'D01-0499540-2400254',
                'Order Status': 'SUCCESS',
                'Price': '29.95',
                'Product Name': 'Project Hail Mary',
                'Quantity Ordered': '1',
                'Seller of Record': 'Audible',
                'Subscription Order Type': 'Not Applicable',
                'Transaction Amount': '0.0'
            }
        ];

        const mapped = rawComponents.map(r => AmazonImporter.mapRow(r).data);
        const processed = AmazonImporter.postProcess({ orders: mapped }).orders;

        assert.strictEqual(processed.length, 2);

        const prime = processed[0];
        assert.strictEqual(prime.item_id, 'DOI_PRIME');
        assert.strictEqual(prime.order_id, 'D01-6880130-3814616');
        assert.strictEqual(prime.product_name, 'Prime Membership Fee');
        assert.strictEqual(prime.category, 'Subscription');
        assert.strictEqual(prime.website, 'Amazon.com');
        assert.strictEqual(prime.order_type, 'digital');
        assert.strictEqual(prime.unit_price_cents, 13900);
        assert.strictEqual(prime.tax_cents, 1268);
        assert.strictEqual(prime.discount_cents, 0);
        assert.strictEqual(prime.total_amount_cents, 15168);
        assert.strictEqual('_isDigitalComponent' in prime, false);

        const audible = processed[1];
        assert.strictEqual(audible.item_id, 'DOI_AUDIBLE');
        assert.strictEqual(audible.category, 'Audiobook');
        assert.strictEqual(audible.website, 'Audible.com');
        assert.strictEqual(audible.unit_price_cents, 2995);
        assert.strictEqual(audible.discount_cents, -2995);
        assert.strictEqual(audible.tax_cents, 0);
        assert.strictEqual(audible.total_amount_cents, 0);
    });
});
