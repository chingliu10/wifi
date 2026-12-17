const express = require('express');
const crypto = require('crypto');
const pool = require('../config/database');
const usage = require('../services/usage/usage-service');
const { formatBytes: formatUsageBytes, normalizeMac: normalizeUsageMac } = require('../services/usage/usage-counters');
const { connectionUsage, savedUsage, liveUsageView } = require('../services/usage/usage-view');
const { REDEEMED_VOUCHER_SALES_SQL, hasSalesPermission, listSales, listVoucherIssuers, getCashierActivity, listCashierVouchers } = require('../services/sales-service');
const { normalizeMacAddress } = require('../utils/mac-address');
const {
  authenticateUser,
  createSession,
  destroySession,
  getUserFromRequest,
  setSessionCookie,
  clearSessionCookie,
  changePassword,
  createClientOwner,
  createCashier
} = require('../services/auth-service');
const omada = require('../services/omada/open-api-client');
const { normalizeLanguage, translate } = require('../i18n/admin');
const {
  provisionSite,
  recordProvisionError,
  getDeviceCredentials,
  getInformHost,
  createDeviceClaim
} = require('../services/omada/provisioning-service');
const {
  detectSiteRadioCapabilities,
  listSiteWifiNetworks,
  createSiteWifiNetwork,
  renameSiteWifiNetwork
} = require('../services/omada/wifi-service');
const {
  previewMobileMoneyPayout,
  requestMobileMoneyPayout,
  mobileMoneyNetworks
} = require('../services/payouts/payout-service');
const {
  MAX_BATCH_QUANTITY,
  getVoucherAdminOptions,
  createVoucherBatch,
  listVoucherBatches,
  getVoucherOverview,
  getCashierVoucherSalesSummary,
  getVoucherBatch,
  cancelVoucherBatch,
  cancelVoucher,
  createCashierVoucherSale,
  getCashierVoucherSale,
  voidCashierVoucherSale
} = require('../services/vouchers/voucher-service');
const {
  createComplimentarySubscription
} = require('../repositories/subscription-repository');
const { getOrCreateDevice } = require('../services/device-service');
const {
  EXPENSE_CATEGORIES,
  PAYMENT_METHODS,
  ASSET_TYPES,
  getAccountingOptions,
  createExpense,
  voidExpense,
  listExpenses,
  createAsset,
  disposeAsset,
  listAssets,
  getAccountingReport
} = require('../services/accounting-service');

const { getCashFlowReport } = require('../services/cash-flow-service');
const { resolveAnalyticsRange, getSalesAnalytics } = require('../services/sales-analytics-service');

const router = express.Router();

const ADMIN_PAGE_SIZE = 25;
const COMPLIMENTARY_DURATIONS = new Set([
  3600,
  25200,
  86400,
  604800,
  2592000
]);

const parseComplimentaryDuration = (value) => {
  const seconds = Number(value);

  if (!Number.isInteger(seconds) || !COMPLIMENTARY_DURATIONS.has(seconds)) {
    return null;
  }

  return seconds;
};

const readCookie = (req, name) => {
  const cookieHeader = String(req.headers.cookie || '');

  for (const pair of cookieHeader.split(';')) {
    const [key, ...valueParts] = pair.trim().split('=');

    if (key === name) {
      return decodeURIComponent(valueParts.join('=') || '');
    }
  }

  return null;
};

const getPage = (value) => {
  const page = Number.parseInt(String(value || '1'), 10);
  return Number.isInteger(page) && page > 0 ? page : 1;
};

const buildPagination = ({
  page,
  total,
  basePath,
  query = {},
  pageParam = 'page'
}) => {
  const totalPages = Math.max(1, Math.ceil(Number(total || 0) / ADMIN_PAGE_SIZE));
  const currentPage = Math.min(Math.max(1, page), totalPages);
  const buildUrl = (targetPage) => {
    const params = new URLSearchParams();

    for (const [key, value] of Object.entries({
      ...query,
      [pageParam]: targetPage
    })) {
      if (value !== undefined && value !== null && String(value) !== '') {
        params.set(key, String(value));
      }
    }

    return basePath + '?' + params.toString();
  };

  const start = Math.max(1, currentPage - 2);
  const end = Math.min(totalPages, currentPage + 2);
  const pages = [];

  for (let number = start; number <= end; number += 1) {
    pages.push({
      number,
      current: number === currentPage,
      url: buildUrl(number)
    });
  }

  return {
    page: currentPage,
    pageSize: ADMIN_PAGE_SIZE,
    total: Number(total || 0),
    totalPages,
    hasPrevious: currentPage > 1,
    hasNext: currentPage < totalPages,
    previousUrl: currentPage > 1 ? buildUrl(currentPage - 1) : null,
    nextUrl: currentPage < totalPages ? buildUrl(currentPage + 1) : null,
    pages
  };
};

const formatLiveClientDuration = (value) => {
  const seconds = Number(value);

  if (!Number.isFinite(seconds) || seconds < 0) {
    return value ? String(value) : '—';
  }

  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);

  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }

  return `${minutes}m`;
};

const firstFiniteNumber = (...values) => {
  for (const value of values) {
    const number = Number(value);

    if (Number.isFinite(number) && number >= 0) {
      return number;
    }
  }

  return null;
};

const normalizeClientBand = (client) => {
  const explicit = String(
    client.band ??
    client.radioBand ??
    client.frequencyBand ??
    client.bandName ??
    client.wifiBand ??
    ''
  ).trim().toLowerCase();

  if (explicit) {
    if (explicit.includes('2.4') || explicit === '2' || explicit === '2g') {
      return '2.4';
    }

    if (explicit.includes('6') || explicit === '6g') {
      return '6';
    }

    if (explicit.includes('5') || explicit === '5g') {
      return '5';
    }
  }

  const frequency = firstFiniteNumber(
    client.frequency,
    client.freq,
    client.channelFrequency,
    client.radioFrequency
  );

  if (frequency !== null) {
    if (frequency < 3000) return '2.4';
    if (frequency < 5950) return '5';
    return '6';
  }

  const channel = firstFiniteNumber(
    client.channel,
    client.radioChannel
  );

  if (channel !== null && channel >= 1 && channel <= 14) {
    return '2.4';
  }

  return 'unknown';
};

const normalizeLiveClient = (client) => {
  const signalValue =
    client.rssi ??
    client.signal ??
    client.signalLevel ??
    client.signalStrength ??
    null;

  const durationValue =
    client.uptime ??
    client.duration ??
    client.connectDuration ??
    client.connectedTime ??
    null;

  const downloadBytes = firstFiniteNumber(
    client.download,
    client.downloaded,
    client.trafficDown,
    client.downTraffic,
    client.downloadTraffic,
    client.rxBytes,
    client.bytesReceived
  );

  const uploadBytes = firstFiniteNumber(
    client.upload,
    client.uploaded,
    client.trafficUp,
    client.upTraffic,
    client.uploadTraffic,
    client.txBytes,
    client.bytesSent
  );

  const downloadActivity = firstFiniteNumber(
    client.downloadActivity,
    client.downActivity,
    client.downloadActivityBytes
  );

  const uploadActivity = firstFiniteNumber(
    client.uploadActivity,
    client.upActivity,
    client.uploadActivityBytes
  );

  return {
    name:
      client.name ||
      client.clientName ||
      client.deviceName ||
      client.hostname ||
      client.hostName ||
      '—',
    mac:
      client.mac ||
      client.clientMac ||
      client.macAddress ||
      '—',
    ip:
      client.ip ||
      client.clientIp ||
      client.ipAddress ||
      '—',
    ssid:
      client.ssid ||
      client.ssidName ||
      client.wlanName ||
      '—',
    ap:
      client.apName ||
      client.deviceName ||
      client.apMac ||
      client.gatewayName ||
      '—',
    signal:
      signalValue === null || signalValue === undefined
        ? '—'
        : String(signalValue).includes('dBm')
          ? String(signalValue)
          : String(signalValue) + ' dBm',
    uptime: formatLiveClientDuration(durationValue),
    connectionUsage: connectionUsage(client),
    download_bytes: downloadBytes,
    upload_bytes: uploadBytes,
    download_activity: downloadActivity,
    upload_activity: uploadActivity,
    signal_dbm:
      signalValue === null || signalValue === undefined
        ? null
        : Number.parseFloat(String(signalValue)),
    band: normalizeClientBand(client)
  };
};

const normalizeClientMac = (value) =>
  normalizeMacAddress(String(value || '').replace(/-/g, ':'));

const loadLiveClientSnapshot = async ({
  selectedSite,
  page
}) => {
  const [clientResult, authRecords, subscriptionResult] = await Promise.all([
    omada.listClients({
      siteId: selectedSite.external_portal_site_id,
      page,
      pageSize: ADMIN_PAGE_SIZE
    }),
    omada.listHotspotAuthedClients({
      siteId: selectedSite.external_portal_site_id,
      page: 1,
      pageSize: 1000
    }),
    pool.query(
      `
        SELECT DISTINCT ON (sub.client_mac)
          sub.client_mac,
          sub.starts_at,
          sub.expires_at,
          sub.access_source,
          COALESCE(
            vb.package_name_snapshot,
            p.name,
            'Complimentary access'
          ) AS package_name,
          COALESCE(
            vb.package_duration_seconds_snapshot,
            p.duration_seconds
          ) AS package_duration_seconds,
          v.code_last4 AS voucher_last4,
          pt.reference AS payment_reference,
          pt.phone AS payment_phone,
          pt.customer_name AS payment_customer_name
        FROM subscriptions sub
        LEFT JOIN packages p ON p.id = sub.package_id
        LEFT JOIN vouchers v ON v.subscription_id = sub.id
        LEFT JOIN voucher_batches vb ON vb.id = v.batch_id
        LEFT JOIN payment_transactions pt
          ON pt.id = sub.payment_transaction_id
        WHERE sub.site_id = $1
          AND sub.client_mac IS NOT NULL
          AND sub.status = 'active'
          AND sub.starts_at <= NOW()
          AND sub.expires_at > NOW()
        ORDER BY sub.client_mac, sub.expires_at DESC
      `,
      [selectedSite.id]
    )
  ]);

  const activeSubscriptions = new Map(
    subscriptionResult.rows
      .map((row) => [
        normalizeClientMac(row.client_mac),
        row
      ])
      .filter(([mac]) => Boolean(mac))
  );

  const validAuthRecords = authRecords
    .filter((record) => record.valid === true)
    .map((record) => ({
      ...record,
      normalizedMac: normalizeClientMac(record.mac)
    }))
    .filter((record) => Boolean(record.normalizedMac));

  const clients = clientResult.rows.map((rawClient) => {
    const client = normalizeLiveClient(rawClient);
    const mac = normalizeClientMac(client.mac);
    const ssid = String(client.ssid || '').trim().toLowerCase();

    const authRecord =
      validAuthRecords.find((record) => {
        if (record.normalizedMac !== mac) return false;

        const recordSsid = String(record.ssid || '').trim().toLowerCase();
        return !recordSsid || !ssid || recordSsid === ssid;
      }) ||
      validAuthRecords.find((record) => record.normalizedMac === mac) ||
      null;

    const subscription = activeSubscriptions.get(mac) || null;

    const directActivity =
      (client.download_activity || 0) +
      (client.upload_activity || 0);

    return {
      ...client,
      access: authRecord ? 'internet' : 'portal',
      has_internet: Boolean(authRecord),
      activity_state:
        !authRecord
          ? 'no-internet'
          : directActivity > 0
            ? 'active'
            : 'waiting',
      activity_active: Boolean(authRecord && directActivity > 0),
      activity_no_internet: !authRecord,
      activity_waiting: Boolean(authRecord && directActivity <= 0),
      auth_type: authRecord ? Number(authRecord.authType) : null,
      package_active: Boolean(subscription),
      subscription_starts_at: subscription?.starts_at || null,
      subscription_expires_at: subscription?.expires_at || null,
      access_source: subscription?.access_source || null,
      access_source_paid: subscription?.access_source === 'paid',
      access_source_voucher: subscription?.access_source === 'voucher',
      access_source_complimentary:
        subscription?.access_source === 'complimentary',
      package_name: subscription?.package_name || null,
      package_duration_seconds:
        subscription?.package_duration_seconds || null,
      voucher_last4: subscription?.voucher_last4 || null,
      payment_reference: subscription?.payment_reference || null,
      payment_phone: subscription?.payment_phone || null,
      payment_customer_name:
        subscription?.payment_customer_name || null,
      subscription_mismatch: Boolean(authRecord && !subscription)
    };
  });

  return {
    clients,
    total: clientResult.total
  };
};

const loadSavedLiveUsage = async ({ req, selectedOrg, selectedSite, clients }) => {
  let summary;
  try {
    summary = await usage.getSummary({ user: req.authUser, organizationId: selectedOrg.id,
      siteId: selectedSite.id, macs: clients.map(client => client.mac) });
  } catch (error) {
    // Optional history must never prevent the existing live-client screen from loading.
    console.error('LIVE CLIENT USAGE UNAVAILABLE:', { code: error.code || 'usage_summary' });
    summary = { installed: false, unavailable: true, clients: [] };
  }
  return liveUsageView({ clients, summary, organizationId: selectedOrg.id, siteId: selectedSite.id, t: req.t });
};



const isOmadaDeviceOnline = (device) => {
  const value =
    device.connected ??
    device.online ??
    device.isConnected ??
    device.status ??
    device.state ??
    null;

  if (typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
    return null;
  }

  const normalized = String(value || '').trim().toLowerCase();

  if (!normalized) return null;

  if (
    ['online', 'connected', 'up', 'active'].includes(normalized)
  ) {
    return true;
  }

  if (
    ['offline', 'disconnected', 'down', 'inactive'].includes(normalized)
  ) {
    return false;
  }

  return null;
};

const loadDashboardBusinessData = async (organizationId) => {
  const [
    statsResult,
    walletResult,
    salesTrendResult,
    packagePerformanceResult,
    recentActivityResult
  ] = await Promise.all([
    pool.query(
      `
        SELECT
          (
            SELECT COUNT(*)
            FROM sites
            WHERE organization_id = $1
              AND active = TRUE
          )::INTEGER AS sites,
          (
            SELECT COUNT(*)
            FROM network_devices nd
            JOIN sites s ON s.id = nd.site_id
            WHERE s.organization_id = $1
              AND nd.active = TRUE
          )::INTEGER AS devices,
          (
            SELECT COUNT(DISTINCT device_id)
            FROM subscriptions sub
            JOIN sites s ON s.id = sub.site_id
            WHERE s.organization_id = $1
          )::INTEGER AS known_devices,
          (
            SELECT COUNT(*)
            FROM subscriptions sub
            JOIN sites s ON s.id = sub.site_id
            WHERE s.organization_id = $1
              AND sub.status = 'active'
              AND sub.starts_at <= NOW()
              AND sub.expires_at > NOW()
          )::INTEGER AS active_subscriptions,
          (
            SELECT COUNT(*)
            FROM subscriptions sub
            JOIN sites s ON s.id = sub.site_id
            WHERE s.organization_id = $1
              AND sub.status = 'active'
              AND sub.starts_at <= NOW()
              AND sub.expires_at > NOW()
              AND sub.access_source = 'paid'
          )::INTEGER AS active_paid,
          (
            SELECT COUNT(*)
            FROM subscriptions sub
            JOIN sites s ON s.id = sub.site_id
            WHERE s.organization_id = $1
              AND sub.status = 'active'
              AND sub.starts_at <= NOW()
              AND sub.expires_at > NOW()
              AND sub.access_source = 'voucher'
          )::INTEGER AS active_voucher,
          (
            SELECT COUNT(*)
            FROM subscriptions sub
            JOIN sites s ON s.id = sub.site_id
            WHERE s.organization_id = $1
              AND sub.status = 'active'
              AND sub.starts_at <= NOW()
              AND sub.expires_at > NOW()
              AND sub.access_source = 'complimentary'
          )::INTEGER AS active_complimentary,
          (
            SELECT COUNT(*)
            FROM payment_transactions
            WHERE organization_id = $1
              AND status = 'paid'
              AND (paid_at AT TIME ZONE 'Africa/Dar_es_Salaam')::date = (NOW() AT TIME ZONE 'Africa/Dar_es_Salaam')::date
          )::INTEGER AS payments_today,
          (
            SELECT COALESCE(SUM(amount_tzs), 0)
            FROM payment_transactions
            WHERE organization_id = $1
              AND status = 'paid'
              AND (paid_at AT TIME ZONE 'Africa/Dar_es_Salaam')::date = (NOW() AT TIME ZONE 'Africa/Dar_es_Salaam')::date
          )::BIGINT AS gateway_sales_today,
          (
            SELECT COUNT(*)
            FROM ${REDEEMED_VOUCHER_SALES_SQL} voucher_sales
            WHERE organization_id = $1
              AND sale_status = 'issued'
              AND (sold_at AT TIME ZONE 'Africa/Dar_es_Salaam')::date = (NOW() AT TIME ZONE 'Africa/Dar_es_Salaam')::date
          )::INTEGER AS cashier_sales_today,
          (
            SELECT COALESCE(SUM(sale_price_tzs), 0)
            FROM ${REDEEMED_VOUCHER_SALES_SQL} voucher_sales
            WHERE organization_id = $1
              AND sale_status = 'issued'
              AND (sold_at AT TIME ZONE 'Africa/Dar_es_Salaam')::date = (NOW() AT TIME ZONE 'Africa/Dar_es_Salaam')::date
          )::BIGINT AS cashier_cash_today,
          (
            SELECT COALESCE(SUM(amount_tzs), 0)
            FROM payment_transactions
            WHERE organization_id = $1
              AND status = 'paid'
          )::NUMERIC(18,2) AS gateway_collected_total,
          (
            SELECT COALESCE(SUM(sale_price_tzs), 0)
            FROM ${REDEEMED_VOUCHER_SALES_SQL} voucher_sales
            WHERE organization_id = $1
              AND sale_status = 'issued'
          )::NUMERIC(18,2) AS cashier_collected_total,
          (
            SELECT COUNT(*)
            FROM payment_transactions
            WHERE organization_id = $1
              AND status = 'paid'
              AND (
                gateway_fee_tzs IS NULL
                OR net_amount_tzs IS NULL
              )
          )::INTEGER AS unreconciled_payments
      `,
      [organizationId]
    ),
    pool.query(
      `
        SELECT
          (
            COALESCE((
              SELECT SUM(
                CASE
                  WHEN entry_type = 'adjustment' AND amount_tzs > 0 THEN 0
                  ELSE amount_tzs
                END
              )
              FROM wallet_entries
              WHERE organization_id = $1
            ), 0)
            -
            COALESCE((
              SELECT SUM(total_amount_tzs)
              FROM payout_transactions
              WHERE organization_id = $1
                AND status IN ('pending', 'processing')
            ), 0)
          )::NUMERIC(18,2) AS available_balance
      `,
      [organizationId]
    ),
    pool.query(
      `
        WITH local_today AS (
          SELECT
            (NOW() AT TIME ZONE 'Africa/Dar_es_Salaam')::date AS day
        ),
        days AS (
          SELECT generate_series(
            (SELECT day FROM local_today) - INTERVAL '6 days',
            (SELECT day FROM local_today),
            INTERVAL '1 day'
          )::date AS day
        ),
        payment_sales AS (
          SELECT
            (paid_at AT TIME ZONE 'Africa/Dar_es_Salaam')::date AS day,
            SUM(amount_tzs)::BIGINT AS amount
          FROM payment_transactions
          WHERE organization_id = $1
            AND status = 'paid'
            AND (paid_at AT TIME ZONE 'Africa/Dar_es_Salaam')::date
              >= (SELECT day FROM local_today) - 6
          GROUP BY
            (paid_at AT TIME ZONE 'Africa/Dar_es_Salaam')::date
        ),
        voucher_sales_by_day AS (
          SELECT
            (sold_at AT TIME ZONE 'Africa/Dar_es_Salaam')::date AS day,
            SUM(sale_price_tzs)::BIGINT AS amount
          FROM ${REDEEMED_VOUCHER_SALES_SQL} voucher_sales
          WHERE organization_id = $1
            AND sale_status = 'issued'
            AND (sold_at AT TIME ZONE 'Africa/Dar_es_Salaam')::date
              >= (SELECT day FROM local_today) - 6
          GROUP BY
            (sold_at AT TIME ZONE 'Africa/Dar_es_Salaam')::date
        )
        SELECT
          days.day,
          COALESCE(payment_sales.amount, 0)::BIGINT AS payment_gateway,
          COALESCE(voucher_sales_by_day.amount, 0)::BIGINT AS voucher_sales,
          (
            COALESCE(payment_sales.amount, 0) +
            COALESCE(voucher_sales_by_day.amount, 0)
          )::BIGINT AS amount
        FROM days
        LEFT JOIN payment_sales ON payment_sales.day = days.day
        LEFT JOIN voucher_sales_by_day
          ON voucher_sales_by_day.day = days.day
        ORDER BY days.day
      `,
      [organizationId]
    ),
    pool.query(
      `
        WITH package_sales AS (
          SELECT
            COALESCE(pt.package_name_snapshot, p.name) AS package_name,
            COUNT(*)::INTEGER AS sales_count,
            SUM(pt.amount_tzs)::BIGINT AS revenue
          FROM payment_transactions pt
          JOIN packages p ON p.id = pt.package_id
          WHERE pt.organization_id = $1
            AND pt.status = 'paid'
            AND pt.paid_at >= NOW() - INTERVAL '30 days'
          GROUP BY COALESCE(pt.package_name_snapshot, p.name)

          UNION ALL

          SELECT
            vs.package_name_snapshot AS package_name,
            COUNT(*)::INTEGER AS sales_count,
            SUM(vs.sale_price_tzs)::BIGINT AS revenue
          FROM ${REDEEMED_VOUCHER_SALES_SQL} vs
          WHERE vs.organization_id = $1
            AND vs.sale_status = 'issued'
            AND vs.sold_at >= NOW() - INTERVAL '30 days'
          GROUP BY vs.package_name_snapshot
        )
        SELECT
          package_name,
          SUM(sales_count)::INTEGER AS sales_count,
          SUM(revenue)::BIGINT AS revenue
        FROM package_sales
        GROUP BY package_name
        ORDER BY revenue DESC, sales_count DESC, package_name
        LIMIT 5
      `,
      [organizationId]
    ),
    pool.query(
      `
        SELECT *
        FROM (
          SELECT
            'payment'::text AS source,
            pt.id,
            COALESCE(pt.customer_name, pt.phone, 'Customer') AS title,
            COALESCE(pt.package_name_snapshot, p.name) AS package_name,
            pt.amount_tzs::BIGINT AS amount_tzs,
            pt.paid_at AS happened_at,
            COALESCE(pt.site_name_snapshot, s.name) AS site_name
          FROM payment_transactions pt
          JOIN packages p ON p.id = pt.package_id
          JOIN sites s ON s.id = p.site_id
          WHERE pt.organization_id = $1
            AND pt.status = 'paid'

          UNION ALL

          SELECT
            'voucher'::text AS source,
            vs.voucher_id AS id,
            COALESCE(u.full_name, u.username) AS title,
            vs.package_name_snapshot AS package_name,
            vs.sale_price_tzs::BIGINT AS amount_tzs,
            vs.sold_at AS happened_at,
            s.name AS site_name
          FROM ${REDEEMED_VOUCHER_SALES_SQL} vs
          JOIN sites s ON s.id = vs.site_id
          LEFT JOIN platform_users u ON u.id = vs.issued_by_user_id
          WHERE vs.organization_id = $1
            AND vs.sale_status = 'issued'
        ) activity
        ORDER BY happened_at DESC NULLS LAST
        LIMIT 8
      `,
      [organizationId]
    )
  ]);

  const stats = statsResult.rows[0] || {};
  const gatewaySalesToday = Number(stats.gateway_sales_today || 0);
  const cashierCashToday = Number(stats.cashier_cash_today || 0);
  const paymentsToday = Number(stats.payments_today || 0);
  const cashierSalesToday = Number(stats.cashier_sales_today || 0);

  return {
    stats: {
      ...stats,
      gateway_sales_today: gatewaySalesToday,
      cashier_cash_today: cashierCashToday,
      total_sales_today: gatewaySalesToday + cashierCashToday,
      sales_count_today: paymentsToday + cashierSalesToday,
      available_balance: Number(
        walletResult.rows[0]?.available_balance || 0
      )
    },
    salesTrend: salesTrendResult.rows.map((row) => ({
      day: row.day,
      amount: Number(row.amount || 0),
      payment_gateway: Number(row.payment_gateway || 0),
      voucher_sales: Number(row.voucher_sales || 0)
    })),
    packagePerformance: packagePerformanceResult.rows.map((row) => ({
      ...row,
      sales_count: Number(row.sales_count || 0),
      revenue: Number(row.revenue || 0)
    })),
    recentActivity: recentActivityResult.rows
  };
};

const loadDashboardNetworkData = async (organizationId) => {
  const sites = (
    await pool.query(
      `
        SELECT
          id,
          name,
          external_portal_site_id
        FROM sites
        WHERE organization_id = $1
          AND active = TRUE
          AND external_portal_site_id IS NOT NULL
        ORDER BY name
      `,
      [organizationId]
    )
  ).rows;

  if (!sites.length) {
    return {
      controllerReachable: false,
      sitesConnected: 0,
      apCount: 0,
      onlineApCount: 0,
      onlineApKnown: false,
      clients: [],
      connectedClients: 0,
      internetClients: 0,
      portalClients: 0,
      access: {
        paid: 0,
        voucher: 0,
        complimentary: 0,
        unknown: 0
      },
      bands: {
        band24: 0,
        band5: 0,
        band6: 0,
        unknown: 0
      },
      signal: {
        good: 0,
        fair: 0,
        poor: 0,
        unknown: 0
      },
      traffic: {
        downloadBytes: 0,
        uploadBytes: 0,
        totalBytes: 0
      },
      topClients: []
    };
  }

  const siteSnapshots = await Promise.all(
    sites.map(async (site) => {
      try {
        const [snapshot, devices] = await Promise.all([
          loadLiveClientSnapshot({
            selectedSite: site,
            page: 1
          }),
          omada.listDevices({
            siteId: site.external_portal_site_id
          })
        ]);

        return {
          ok: true,
          site,
          clients: snapshot.clients,
          devices
        };
      } catch (error) {
        console.error('DASHBOARD OMADA SITE ERROR:', {
          siteId: site.id,
          siteName: site.name,
          message: error.message
        });

        return {
          ok: false,
          site,
          clients: [],
          devices: []
        };
      }
    })
  );

  const reachableSites = siteSnapshots.filter((snapshot) => snapshot.ok);
  const clients = reachableSites.flatMap((snapshot) =>
    snapshot.clients.map((client) => ({
      ...client,
      site_id: snapshot.site.id,
      site_name: snapshot.site.name
    }))
  );
  const devices = reachableSites.flatMap((snapshot) => snapshot.devices);

  const bandCounts = {
    band24: 0,
    band5: 0,
    band6: 0,
    unknown: 0
  };
  const signalCounts = {
    good: 0,
    fair: 0,
    poor: 0,
    unknown: 0
  };
  const accessCounts = {
    paid: 0,
    voucher: 0,
    complimentary: 0,
    unknown: 0
  };

  let downloadBytes = 0;
  let uploadBytes = 0;

  clients.forEach((client) => {
    if (client.band === '2.4') bandCounts.band24 += 1;
    else if (client.band === '5') bandCounts.band5 += 1;
    else if (client.band === '6') bandCounts.band6 += 1;
    else bandCounts.unknown += 1;

    const signal = Number(client.signal_dbm);

    if (!Number.isFinite(signal)) {
      signalCounts.unknown += 1;
    } else if (signal >= -67) {
      signalCounts.good += 1;
    } else if (signal >= -75) {
      signalCounts.fair += 1;
    } else {
      signalCounts.poor += 1;
    }

    if (client.has_internet) {
      if (client.access_source === 'paid') accessCounts.paid += 1;
      else if (client.access_source === 'voucher') accessCounts.voucher += 1;
      else if (client.access_source === 'complimentary') {
        accessCounts.complimentary += 1;
      } else {
        accessCounts.unknown += 1;
      }
    }

    downloadBytes += Number(client.download_bytes || 0);
    uploadBytes += Number(client.upload_bytes || 0);
  });

  const deviceOnlineStates = devices
    .map(isOmadaDeviceOnline)
    .filter((value) => value !== null);

  const topClients = [...clients]
    .map((client) => ({
      name: client.name,
      mac: client.mac,
      site_name: client.site_name,
      band: client.band,
      signal_dbm: client.signal_dbm,
      access_source: client.access_source,
      package_name: client.package_name,
      has_internet: client.has_internet,
      total_bytes:
        Number(client.download_bytes || 0) +
        Number(client.upload_bytes || 0)
    }))
    .sort((a, b) => b.total_bytes - a.total_bytes)
    .slice(0, 5);

  return {
    controllerReachable: reachableSites.length > 0,
    sitesConnected: reachableSites.length,
    apCount: devices.length,
    onlineApCount: deviceOnlineStates.filter(Boolean).length,
    onlineApKnown: deviceOnlineStates.length > 0,
    connectedClients: clients.length,
    internetClients: clients.filter((client) => client.has_internet).length,
    portalClients: clients.filter((client) => !client.has_internet).length,
    clients,
    access: accessCounts,
    bands: bandCounts,
    signal: signalCounts,
    traffic: {
      downloadBytes,
      uploadBytes,
      totalBytes: downloadBytes + uploadBytes
    },
    topClients
  };
};

const loadDashboardData = async (organizationId) => {
  const [business, network] = await Promise.all([
    loadDashboardBusinessData(organizationId),
    loadDashboardNetworkData(organizationId)
  ]);

  return {
    business,
    network,
    updatedAt: new Date().toISOString()
  };
};

const slugify = (value) =>
  String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100);

const createPortalKey = () =>
  crypto.randomBytes(24).toString('base64url');

const getPublicBaseUrl = (req) => {
  const configured = String(process.env.PUBLIC_BASE_URL || '').trim();

  if (configured) {
    return configured.replace(/\/$/, '');
  }

  const forwardedProto = String(req.headers['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim();
  const protocol = forwardedProto || req.protocol || 'https';

  return `${protocol}://${req.get('host')}`;
};

const ensurePortalKeys = async (sites) => {
  const result = [];

  for (const site of sites) {
    let portalKey = site.portal_key;

    if (!portalKey) {
      portalKey = createPortalKey();

      await pool.query(
        `
          UPDATE sites
          SET
            portal_key = $2,
            updated_at = NOW()
          WHERE id = $1
            AND portal_key IS NULL
        `,
        [site.id, portalKey]
      );

      const refreshed = await pool.query(
        'SELECT portal_key FROM sites WHERE id = $1 LIMIT 1',
        [site.id]
      );

      portalKey = refreshed.rows[0]?.portal_key || portalKey;
    }

    result.push({
      ...site,
      portal_key: portalKey
    });
  }

  return result;
};

const requireAuth = async (req, res, next) => {
  try {
    const user = await getUserFromRequest(req);

    if (!user) {
      return res.redirect('/admin/login');
    }

    req.authUser = user;
    next();
  } catch (error) {
    console.error('ADMIN AUTH ERROR:', error);
    res.status(500).send('Unable to authenticate.');
  }
};

const requireSuperAdmin = (req, res, next) => {
  if (!req.authUser || req.authUser.role !== 'super_admin') {
    return res.status(403).send('Super admin access is required.');
  }

  next();
};

const requireOwnerOrSuperAdmin = (req, res, next) => {
  if (
    !req.authUser ||
    !['super_admin', 'client_owner'].includes(req.authUser.role)
  ) {
    return res.status(403).send('Owner access is required.');
  }

  next();
};

const getOrganizations = async (user) => {
  if (user.role !== 'super_admin') {
    const result = await pool.query(
      `
        SELECT
          id,
          name,
          slug,
          owner_name,
          owner_phone,
          active,
          vouchers_enabled,
          voucher_portal_enabled,
          created_at
        FROM organizations
        WHERE id = $1
          AND active = TRUE
        LIMIT 1
      `,
      [user.organization_id]
    );

    return result.rows;
  }

  const result = await pool.query(`
    SELECT
      id,
      name,
      slug,
      owner_name,
      owner_phone,
      active,
      vouchers_enabled,
      voucher_portal_enabled,
      created_at
    FROM organizations
    WHERE active = TRUE
    ORDER BY name
  `);

  return result.rows;
};

const getSelectedOrganization = async (req) => {
  const organizations = await getOrganizations(req.authUser);

  if (!organizations.length) {
    return { organizations, selectedOrg: null };
  }

  if (req.authUser.role !== 'super_admin') {
    return {
      organizations: [{ ...organizations[0], selected: true }],
      selectedOrg: organizations[0]
    };
  }

  const requestedId = Number(
    req.query.org ||
    req.body?.organizationId
  );

  const selectedOrg =
    organizations.find((org) => Number(org.id) === requestedId) ||
    organizations[0];

  const options = organizations.map((org) => ({
    ...org,
    selected: Number(org.id) === Number(selectedOrg.id)
  }));

  return { organizations: options, selectedOrg };
};

const renderAdmin = (req, res, view, data) => {
  const title = data.titleKey
    ? req.t(data.titleKey)
    : data.title || 'Solidus WiFi';

  return res.render(view, {
    layout: 'admin',
    ...data,
    title,
    language: req.language,
    isEnglish: req.language === 'en',
    isSwahili: req.language === 'sw',
    currentUser: req.authUser,
    isSuperAdmin: req.authUser?.role === 'super_admin',
    isClientOwner: req.authUser?.role === 'client_owner',
    isCashier: req.authUser?.role === 'cashier'
  });
};

const ensureVoucherFeatureEnabled = (selectedOrg) => {
  if (!selectedOrg?.vouchers_enabled) {
    const error = new Error('Voucher management is not enabled for this client');
    error.statusCode = 404;
    throw error;
  }
};

const csvCell = (value) => {
  const text = String(value ?? '');

  if (!/[",\n\r]/.test(text)) {
    return text;
  }

  return '"' + text.replace(/"/g, '""') + '"';
};

const isIsoDate = (value) => {
  const text = String(value || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const date = new Date(text + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === text;
};

const getDarEsSalaamToday = () => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Africa/Dar_es_Salaam',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date());

  const values = Object.fromEntries(
    parts
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, part.value])
  );

  return `${values.year}-${values.month}-${values.day}`;
};

const shiftIsoDate = (isoDate, days) => {
  const date = new Date(isoDate + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() + Number(days || 0));
  return date.toISOString().slice(0, 10);
};

const resolveVoucherSalesRange = ({
  range,
  from,
  to
}) => {
  const today = getDarEsSalaamToday();
  const safeRange = [
    'today',
    'yesterday',
    'last7',
    'last30',
    'this_month',
    'last_month',
    'custom',
    'all'
  ].includes(String(range || '').toLowerCase())
    ? String(range).toLowerCase()
    : 'today';

  let startDate = today;
  let endDate = today;

  if (safeRange === 'yesterday') {
    startDate = shiftIsoDate(today, -1);
    endDate = startDate;
  } else if (safeRange === 'last7') {
    startDate = shiftIsoDate(today, -6);
  } else if (safeRange === 'last30') {
    startDate = shiftIsoDate(today, -29);
  } else if (safeRange === 'this_month') {
    startDate = today.slice(0, 8) + '01';
  } else if (safeRange === 'last_month') {
    const [year, month] = today.split('-').map(Number);
    const start = new Date(Date.UTC(year, month - 2, 1));
    const end = new Date(Date.UTC(year, month - 1, 0));

    startDate = start.toISOString().slice(0, 10);
    endDate = end.toISOString().slice(0, 10);
  } else if (safeRange === 'custom') {
    if (isIsoDate(from) && isIsoDate(to) && from <= to) {
      startDate = from;
      endDate = to;
    } else {
      return {
        range: 'today',
        startDate: today,
        endDate: today
      };
    }
  } else if (safeRange === 'all') {
    startDate = null;
    endDate = null;
  }

  return {
    range: safeRange,
    startDate,
    endDate
  };
};

const resolveAccountingRange = ({
  range,
  from,
  to
}) =>
  resolveVoucherSalesRange({
    range: String(range || '').trim() || 'this_month',
    from,
    to
  });

const buildAccountingRangeView = (range) => ({
  ...range,
  isToday: range.range === 'today',
  isYesterday: range.range === 'yesterday',
  isLast7: range.range === 'last7',
  isLast30: range.range === 'last30',
  isThisMonth: range.range === 'this_month',
  isLastMonth: range.range === 'last_month',
  isAll: range.range === 'all',
  isCustom: range.range === 'custom'
});

const buildExpenseCategoryOptions = (req, selected = '') =>
  Array.from(EXPENSE_CATEGORIES).map((value) => ({
    value,
    label: req.t('expenses.category.' + value),
    selected: value === selected
  }));

const buildExpensePaymentMethodOptions = (req, selected = 'cash') =>
  Array.from(PAYMENT_METHODS).map((value) => ({
    value,
    label: req.t('expenses.paymentMethod.' + value),
    selected: value === selected
  }));

const buildAssetTypeOptions = (req, selected = '') =>
  Array.from(ASSET_TYPES).map((value) => ({
    value,
    label: req.t('assets.type.' + value),
    selected: value === selected
  }));

const renderSalesReport = async (req, res, ownOnly) => {
  try {
    if (!hasSalesPermission(req.authUser, ownOnly ? 'sales.view_own' : 'sales.view_organization')) {
      return res.status(403).send('Sales access is not permitted.');
    }
    const { organizations, selectedOrg } = await getSelectedOrganization(req);
    if (!selectedOrg) return res.status(404).send('Business not found.');
    const range = resolveVoucherSalesRange({ range: req.query.range, from: req.query.from, to: req.query.to });
    const filters = {
      source: ownOnly ? 'voucher' : ['gateway', 'voucher'].includes(req.query.source) ? req.query.source : '',
      siteId: ownOnly ? null : Number(req.query.siteId) || null,
      issuerId: ownOnly ? null : Number(req.query.issuerId || req.query.cashierId) || null,
      search: String(req.query.search || '').trim().slice(0, 100)
    };
    const [report, activity, sitesResult, issuers] = await Promise.all([
      listSales({ user: req.authUser, organizationId: selectedOrg.id,
        ...filters, issuerUserId: filters.issuerId, startDate: range.startDate,
        endDate: range.endDate, page: getPage(req.query.page), pageSize: ADMIN_PAGE_SIZE }),
      ownOnly ? getCashierActivity({ user: req.authUser, startDate: range.startDate, endDate: range.endDate }) : null,
      ownOnly ? { rows: [] } : pool.query('SELECT id, name FROM sites WHERE organization_id = $1 ORDER BY name', [selectedOrg.id]),
      ownOnly ? [] : listVoucherIssuers({ user: req.authUser, organizationId: selectedOrg.id })
    ]);
    const basePath = ownOnly ? '/admin/cashier/report' : '/admin/sales';
    return renderAdmin(req, res, 'admin/sales', {
      titleKey: ownOnly ? 'sales.myReport' : 'sales.allSales', organizations, selectedOrg,
      ownOnly, report, activity, basePath, filters,
      range: buildAccountingRangeView(range),
      rangeOptions: ['today', 'yesterday', 'last7', 'last30', 'this_month', 'last_month', 'all', 'custom']
        .map(value => ({ value, label: req.t('sales.range.' + value), selected: value === range.range })),
      sourceOptions: ['', 'voucher', 'gateway'].map(value => ({ value,
        label: req.t('sales.source.' + (value || 'all')), selected: value === filters.source })),
      sites: sitesResult.rows.map(site => ({ ...site, selected: Number(site.id) === filters.siteId })),
      issuers: issuers.map(issuer => ({ ...issuer, selected: Number(issuer.id) === filters.issuerId })),
      sales: report.sales.map(sale => ({ ...sale, isVoucher: sale.source === 'voucher',
        hasFee: sale.gateway_fee_tzs !== null, hasNet: sale.net_amount_tzs !== null,
        receiptUrl: ownOnly ? '/admin/cashier/sales/' + sale.id : null })),
      pagination: buildPagination({ page: report.page, total: report.total, basePath,
        query: { org: ownOnly ? '' : selectedOrg.id, range: range.range,
          from: range.range === 'custom' ? range.startDate : '', to: range.range === 'custom' ? range.endDate : '',
          source: ownOnly ? '' : filters.source, siteId: filters.siteId || '',
          issuerId: filters.issuerId || '', search: filters.search } })
    });
  } catch (error) {
    console.error('SALES REPORT ERROR:', error);
    return res.status(error.statusCode || 500).send('Unable to load sales report.');
  }
};

const renderVoucherAdmin = async ({
  req,
  res,
  organizations,
  selectedOrg,
  error = null
}) => {
  ensureVoucherFeatureEnabled(selectedOrg);

  const requestedTab = String(req.query.tab || '').toLowerCase();
  const activeTab = error
    ? 'batches'
    : ['overview', 'vouchers', 'cashier', 'batches'].includes(requestedTab)
      ? requestedTab
      : 'overview';

  const batchPage = getPage(req.query.page);
  const activityPage = getPage(req.query.activityPage);
  const voucherStatus = String(req.query.voucherStatus || '');
  const voucherSource = String(req.query.voucherSource || '');
  const voucherSearch = String(req.query.voucherSearch || '');
  const voucherSalesRange = resolveVoucherSalesRange({
    range: req.query.voucherRange,
    from: req.query.voucherFrom,
    to: req.query.voucherTo
  });

  const activitySource =
    activeTab === 'cashier'
      ? 'cashier'
      : activeTab === 'overview'
        ? ''
        : voucherSource;

  const activityStatus =
    activeTab === 'overview'
      ? ''
      : voucherStatus;

  const activitySearch =
    activeTab === 'overview'
      ? ''
      : voucherSearch;

  const activityPageSize =
    activeTab === 'overview'
      ? 8
      : ADMIN_PAGE_SIZE;

  const [
    { sites, packages },
    batchResult,
    voucherOverview,
    cashierSummary
  ] = await Promise.all([
    getVoucherAdminOptions(selectedOrg.id),
    listVoucherBatches({
      organizationId: selectedOrg.id,
      page: batchPage,
      pageSize: ADMIN_PAGE_SIZE
    }),
    getVoucherOverview({
      organizationId: selectedOrg.id,
      status: activityStatus,
      source: activitySource,
      search: activitySearch,
      startDate:
        activeTab === 'cashier'
          ? voucherSalesRange.startDate
          : null,
      endDate:
        activeTab === 'cashier'
          ? voucherSalesRange.endDate
          : null,
      page: activeTab === 'overview' ? 1 : activityPage,
      pageSize: activityPageSize
    }),
    getCashierVoucherSalesSummary({
      organizationId: selectedOrg.id,
      startDate: voucherSalesRange.startDate,
      endDate: voucherSalesRange.endDate
    })
  ]);

  const batchPagination = buildPagination({
    page: batchPage,
    total: batchResult.total,
    basePath: '/admin/vouchers',
    query: {
      org: selectedOrg.id,
      tab: 'batches'
    }
  });

  const activityPagination = buildPagination({
    page: activityPage,
    total: voucherOverview.total,
    basePath: '/admin/vouchers',
    pageParam: 'activityPage',
    query: {
      org: selectedOrg.id,
      tab: activeTab,
      voucherStatus: voucherOverview.filters.status,
      voucherSource:
        activeTab === 'cashier'
          ? ''
          : voucherOverview.filters.source,
      voucherSearch: voucherOverview.filters.search,
      voucherRange:
        activeTab === 'cashier'
          ? voucherSalesRange.range
          : '',
      voucherFrom:
        activeTab === 'cashier' && voucherSalesRange.range === 'custom'
          ? voucherSalesRange.startDate
          : '',
      voucherTo:
        activeTab === 'cashier' && voucherSalesRange.range === 'custom'
          ? voucherSalesRange.endDate
          : ''
    }
  });

  const stats = {
    ...voucherOverview.stats,
    invalid:
      Number(voucherOverview.stats.cancelled || 0) +
      Number(voucherOverview.stats.expired || 0)
  };

  return renderAdmin(req, res, 'admin/vouchers', {
    titleKey: 'vouchers.title',
    organizations,
    selectedOrg,
    sites,
    packages,
    batches: batchResult.batches,
    batchPagination,
    voucherStats: stats,
    voucherActivity: voucherOverview.vouchers,
    voucherActivityPagination: activityPagination,
    cashierSummary,
    voucherSalesRange: {
      ...voucherSalesRange,
      isToday: voucherSalesRange.range === 'today',
      isLast7: voucherSalesRange.range === 'last7',
      isLast30: voucherSalesRange.range === 'last30',
      isThisMonth: voucherSalesRange.range === 'this_month',
      isLastMonth: voucherSalesRange.range === 'last_month',
      isCustom: voucherSalesRange.range === 'custom',
      isAll: voucherSalesRange.range === 'all'
    },
    voucherFilters: {
      ...voucherOverview.filters,
      statusUnused: voucherOverview.filters.status === 'unused',
      statusRedeemed: voucherOverview.filters.status === 'redeemed',
      statusExpired: voucherOverview.filters.status === 'expired',
      statusCancelled: voucherOverview.filters.status === 'cancelled',
      sourceAdmin: voucherOverview.filters.source === 'admin',
      sourceCashier: voucherOverview.filters.source === 'cashier'
    },
    activeTab,
    tabOverview: activeTab === 'overview',
    tabVouchers: activeTab === 'vouchers',
    tabCashier: activeTab === 'cashier',
    tabBatches: activeTab === 'batches',
    canCreateBatch: Boolean(sites.length && packages.length),
    openCreateModal: Boolean(error),
    maxBatchQuantity: MAX_BATCH_QUANTITY,
    error
  });
};

router.get('/login', async (req, res) => {
  const language = normalizeLanguage(
    req.query.lang || readCookie(req, 'solidus_admin_lang') || 'en'
  );

  if (req.query.lang) {
    res.cookie('solidus_admin_lang', language, {
      httpOnly: false,
      sameSite: 'lax',
      secure: String(req.headers['x-forwarded-proto'] || req.protocol) === 'https',
      maxAge: 365 * 24 * 60 * 60 * 1000
    });
  }

  try {
    const user = await getUserFromRequest(req);

    if (user) {
      return res.redirect('/admin');
    }
  } catch (error) {
    console.error('LOGIN SESSION CHECK ERROR:', error);
  }

  res.render('admin/login', {
    layout: 'auth',
    title: translate(language, 'login.signIn'),
    language,
    isEnglish: language === 'en',
    isSwahili: language === 'sw'
  });
});

router.post('/login', async (req, res) => {
  const language = normalizeLanguage(
    req.body.language || readCookie(req, 'solidus_admin_lang') || 'en'
  );

  try {
    const user = await authenticateUser({
      username: req.body.username,
      password: req.body.password
    });

    if (!user) {
      return res.status(401).render('admin/login', {
        layout: 'auth',
        title: translate(language, 'login.signIn'),
        language,
        isEnglish: language === 'en',
        isSwahili: language === 'sw',
        username: String(req.body.username || '').trim(),
        error: translate(language, 'login.invalid')
      });
    }

    const token = await createSession(user.id);
    setSessionCookie(req, res, token);

    res.redirect('/admin');
  } catch (error) {
    console.error('ADMIN LOGIN ERROR:', error);

    res.status(500).render('admin/login', {
      layout: 'auth',
      title: translate(language, 'login.signIn'),
      language,
      isEnglish: language === 'en',
      isSwahili: language === 'sw',
      username: String(req.body.username || '').trim(),
      error: translate(language, 'login.error')
    });
  }
});

router.post('/logout', async (req, res) => {
  try {
    const cookieHeader = String(req.headers.cookie || '');
    const match = cookieHeader.match(/(?:^|;\s*)solidus_session=([^;]+)/);
    const token = match ? decodeURIComponent(match[1]) : null;

    await destroySession(token);
  } catch (error) {
    console.error('ADMIN LOGOUT ERROR:', error);
  }

  clearSessionCookie(req, res);
  res.redirect('/admin/login');
});

router.use(requireAuth);

router.get('/app', (req, res) => {
  return res.redirect(302, '/admin');
});

router.use((req, res, next) => {
  const requested = req.query.lang;
  const language = normalizeLanguage(
    requested || readCookie(req, 'solidus_admin_lang') || 'en'
  );

  if (requested) {
    res.cookie('solidus_admin_lang', language, {
      httpOnly: false,
      sameSite: 'lax',
      secure: String(req.headers['x-forwarded-proto'] || req.protocol) === 'https',
      maxAge: 365 * 24 * 60 * 60 * 1000
    });
  }

  req.language = language;
  req.t = (key) => translate(language, key);
  next();
});

router.use((req, res, next) => {
  if (req.authUser?.role !== 'cashier') {
    return next();
  }

  const allowed =
    req.path === '/cashier' ||
    req.path.startsWith('/cashier/') ||
    req.path === '/account/password';

  if (!allowed) {
    return res.redirect('/admin/cashier');
  }

  return next();
});

router.get('/account/password', async (req, res) => {
  const { organizations, selectedOrg } = await getSelectedOrganization(req);

  return renderAdmin(req, res, 'admin/change-password', {
    titleKey: 'account.changePassword',
    organizations,
    selectedOrg,
    success:
      String(req.query.updated || '') === '1'
        ? req.t('account.passwordUpdated')
        : null
  });
});

router.post('/account/password', async (req, res) => {
  const { organizations, selectedOrg } = await getSelectedOrganization(req);
  const currentPassword = String(req.body.currentPassword || '');
  const newPassword = String(req.body.newPassword || '');
  const confirmPassword = String(req.body.confirmPassword || '');

  const renderError = (message) =>
    renderAdmin(req, res.status(400), 'admin/change-password', {
      titleKey: 'account.changePassword',
      organizations,
      selectedOrg,
      error: message
    });

  if (
    newPassword.length < 8 ||
    newPassword.length > 128
  ) {
    return renderError(req.t('account.passwordInvalid'));
  }

  if (newPassword !== confirmPassword) {
    return renderError(req.t('account.passwordMismatch'));
  }

  try {
    await changePassword({
      userId: req.authUser.id,
      currentPassword,
      newPassword
    });

    const token = await createSession(req.authUser.id);
    setSessionCookie(req, res, token);

    return res.redirect('/admin/account/password?updated=1');
  } catch (error) {
    if (error.code === 'INVALID_CURRENT_PASSWORD') {
      return renderError(req.t('account.currentPasswordWrong'));
    }

    if (error.code === 'PASSWORD_UNCHANGED') {
      return renderError(req.t('account.passwordSame'));
    }

    console.error('ADMIN CHANGE PASSWORD ERROR:', error);

    return res.status(500).send('Unable to change password.');
  }
});

router.get('/cashier', async (req, res) => {
  try {
    const { organizations, selectedOrg } = await getSelectedOrganization(req);

    if (req.authUser.role !== 'cashier') {
      return res.redirect('/admin/cashiers' + (selectedOrg ? '?org=' + selectedOrg.id : ''));
    }

    const siteResult = await pool.query(
      `
        SELECT id, name
        FROM sites
        WHERE id = $1
          AND organization_id = $2
          AND active = TRUE
        LIMIT 1
      `,
      [req.authUser.site_id, req.authUser.organization_id]
    );

    const site = siteResult.rows[0] || null;
    const canSell = Boolean(
      site &&
      selectedOrg?.vouchers_enabled &&
      selectedOrg?.voucher_portal_enabled
    );

    const packages = canSell
      ? (
          await pool.query(
            `
              SELECT
                id,
                name,
                price_tzs,
                duration_seconds
              FROM packages
              WHERE site_id = $1
                AND active = TRUE
                AND deleted_at IS NULL
              ORDER BY sort_order, id
            `,
            [site.id]
          )
        ).rows
      : [];

    const stats = await getCashierActivity({ user: req.authUser });

    const recentSales = (
      await pool.query(
        `
          SELECT
            vs.id,
            vs.package_name_snapshot,
            vs.sale_price_tzs,
            vs.issued_at,
            v.code_last4,
            v.status AS voucher_status,
            v.redeemed_at
          FROM voucher_sales vs
          JOIN vouchers v ON v.id = vs.voucher_id
          WHERE vs.cashier_user_id = $1
          ORDER BY vs.issued_at DESC
          LIMIT 12
        `,
        [req.authUser.id]
      )
    ).rows;

    return renderAdmin(req, res, 'admin/cashier', {
      titleKey: 'cashier.title',
      organizations,
      selectedOrg,
      site,
      packages,
      canSell,
      stats,
      recentSales,
      saleRequestKey: crypto.randomUUID(),
      voided: String(req.query.voided || '') === '1',
      error:
        !selectedOrg?.vouchers_enabled
          ? req.t('cashier.vouchersDisabled')
          : !selectedOrg?.voucher_portal_enabled
            ? req.t('cashier.portalDisabled')
            : !site
              ? req.t('cashier.siteUnavailable')
              : null
    });
  } catch (error) {
    console.error('CASHIER DASHBOARD ERROR:', error);
    return res.status(500).send('Unable to load cashier.');
  }
});

router.get('/cashier/report', (req, res) => renderSalesReport(req, res, true));

router.get('/cashier/vouchers', async (req, res) => {
  try {
    if (!hasSalesPermission(req.authUser, 'vouchers.view_own')) {
      return res.status(403).send('Cashier access is required.');
    }
    const { organizations, selectedOrg } = await getSelectedOrganization(req);
    const status = ['unused', 'redeemed', 'voided', 'cancelled', 'expired'].includes(req.query.status) ? req.query.status : '';
    const search = String(req.query.search || '').trim().slice(0, 100);
    const result = await listCashierVouchers({ user: req.authUser, status, search,
      page: getPage(req.query.page), pageSize: ADMIN_PAGE_SIZE });
    return renderAdmin(req, res, 'admin/cashier-vouchers', {
      titleKey: 'sales.myVouchers', organizations, selectedOrg, vouchers: result.vouchers,
      filters: { status, search },
      statusOptions: ['', 'unused', 'redeemed', 'voided', 'cancelled', 'expired'].map(value => ({ value,
        label: value ? req.t('status.' + value) : req.t('common.allStatuses'), selected: value === status })),
      pagination: buildPagination({ page: result.page, total: result.total,
        basePath: '/admin/cashier/vouchers', query: { status, search } })
    });
  } catch (error) {
    console.error('CASHIER VOUCHER HISTORY ERROR:', error);
    return res.status(error.statusCode || 500).send('Unable to load voucher history.');
  }
});

router.get('/sales', requireOwnerOrSuperAdmin, (req, res) => renderSalesReport(req, res, false));

router.get('/usage', requireOwnerOrSuperAdmin, async (req, res) => {
  try {
    const { organizations, selectedOrg } = await getSelectedOrganization(req);
    if (!selectedOrg) return res.status(404).send('Business not found.');
    const installed = await usage.isInstalled();
    const range = resolveVoucherSalesRange({ range: req.query.range || 'today', from: req.query.from, to: req.query.to });
    if (!range.startDate || !range.endDate) return res.status(400).send('Choose a date range.');
    const siteId = Number(req.query.siteId) || null;
    const mac = req.query.mac ? normalizeUsageMac(req.query.mac) : null;
    if (req.query.mac && !mac) return res.status(400).send('Invalid device.');
    const search = String(req.query.search || '').trim().slice(0, 100);
    const report = installed ? await usage.getReport({ user: req.authUser, organizationId: selectedOrg.id,
      siteId, mac, search, startDate: range.startDate, endDate: range.endDate }) : null;
    const deviceSummary = installed && mac && siteId ? await usage.getSummary({ user: req.authUser,
      organizationId: selectedOrg.id, siteId, macs: [mac] }) : null;
    const baseQuery = new URLSearchParams({ org: String(selectedOrg.id), range: 'custom', from: range.startDate, to: range.endDate });
    const formatRow = row => ({ ...row, downloadLabel: formatUsageBytes(row.download ?? row.download_total),
      uploadLabel: formatUsageBytes(row.upload ?? row.upload_total),
      totalLabel: formatUsageBytes(BigInt(row.download ?? row.download_total ?? 0) + BigInt(row.upload ?? row.upload_total ?? 0)) });
    return renderAdmin(req, res, 'admin/usage', { titleKey: mac ? 'usage.deviceHistory' : 'usage.title', organizations, selectedOrg, installed,
      range: buildAccountingRangeView(range), siteId, search, mac,
      deviceRecorded: deviceSummary ? savedUsage(deviceSummary.clients[0]) : null,
      liveClientsUrl: '/admin/live-clients?org=' + selectedOrg.id + (siteId ? '&siteId=' + siteId : ''),
      rangeOptions: ['today','yesterday','last7','last30','this_month','last_month','custom']
        .map(value => ({ value, label: req.t('sales.range.' + value), selected: value === range.range })),
      sites: report?.sites.map(site => ({ ...site, selected: Number(site.id) === siteId,
        configured: Boolean(site.external_portal_site_id), status: !site.enabled ? req.t('usage.paused')
          : site.last_error_code ? req.t('usage.needsAttention') : !site.last_success_at ? req.t('usage.waiting')
            : Date.now() - new Date(site.last_success_at).getTime() > 180000 ? req.t('usage.stale') : req.t('usage.collecting') })) || [],
      totals: report ? formatRow(report.totals) : null,
      partial: report?.sites.some(site => (!siteId || Number(site.id) === siteId) &&
        (!site.enabled || site.last_error_code || !site.last_success_at || Date.now() - new Date(site.last_success_at).getTime() > 180000)),
      clients: report?.clients.map(row => ({ ...formatRow(row),
        detailUrl: '/admin/usage?' + baseQuery + '&siteId=' + row.site_id + '&mac=' + encodeURIComponent(row.client_mac),
        canReward: report.sites.some(site => Number(site.id) === Number(row.site_id) && site.active && site.external_portal_site_id) })) || [],
      days: report?.days.map(formatRow) || [], sessions: report?.sessions.map(formatRow) || [],
      backUrl: '/admin/usage?' + baseQuery, rewarded: String(req.query.rewarded || '') === '1' });
  } catch (error) {
    console.error('USAGE REPORT UNAVAILABLE:', { code: error.code || 'usage_report' });
    return res.status(error.statusCode || 500).send('Unable to load usage history.');
  }
});

router.post('/usage/sites/:siteId/collection', requireOwnerOrSuperAdmin, async (req, res) => {
  try {
    const { selectedOrg } = await getSelectedOrganization(req);
    if (!selectedOrg || !await usage.isInstalled()) return res.status(400).send('Usage history setup is incomplete.');
    await usage.setCollection({ user: req.authUser, organizationId: selectedOrg.id,
      siteId: Number(req.params.siteId), enabled: req.body.enabled === 'true' });
    return res.redirect('/admin/usage?org=' + selectedOrg.id);
  } catch (error) { return res.status(error.statusCode || 500).send('Unable to change usage collection.'); }
});

router.post('/cashier/sales', async (req, res) => {
  try {
    if (req.authUser.role !== 'cashier') {
      return res.status(403).send('Cashier access is required.');
    }

    const created = await createCashierVoucherSale({
      organizationId: req.authUser.organization_id,
      siteId: req.authUser.site_id,
      packageId: Number(req.body.packageId),
      cashierUserId: req.authUser.id,
      requestKey: req.body.requestKey
    });

    return res.redirect('/admin/cashier/sales/' + created.sale.id);
  } catch (error) {
    console.error('CASHIER VOUCHER SALE ERROR:', error);
    return res.status(error.statusCode || 400).send(
      error.message || 'Unable to issue voucher.'
    );
  }
});

router.post('/cashier/sales/:id/void', async (req, res) => {
  try {
    if (req.authUser.role !== 'cashier') {
      return res.status(403).send('Cashier access is required.');
    }

    await voidCashierVoucherSale({
      cashierUserId: req.authUser.id,
      saleId: Number(req.params.id)
    });

    return res.redirect('/admin/cashier?voided=1');
  } catch (error) {
    console.error('VOID CASHIER VOUCHER SALE ERROR:', error);

    if (error.code === 'CASHIER_VOUCHER_NOT_VOIDABLE') {
      return res.status(409).send(
        'This voucher has already been used and cannot be voided.'
      );
    }

    return res.status(error.statusCode || 400).send(
      error.message || 'Unable to void voucher.'
    );
  }
});

router.get('/cashier/sales/:id', async (req, res) => {
  try {
    if (req.authUser.role !== 'cashier') {
      return res.status(403).send('Cashier access is required.');
    }

    const sale = await getCashierVoucherSale({
      cashierUserId: req.authUser.id,
      saleId: Number(req.params.id)
    });

    if (!sale) {
      return res.status(404).send('Voucher sale not found.');
    }

    const { organizations, selectedOrg } = await getSelectedOrganization(req);

    return renderAdmin(req, res, 'admin/cashier-receipt', {
      titleKey: 'cashier.voucherReady',
      organizations,
      selectedOrg,
      sale
    });
  } catch (error) {
    console.error('CASHIER VOUCHER RECEIPT ERROR:', error);
    return res.status(500).send('Unable to load voucher sale.');
  }
});

router.get('/cashiers', requireOwnerOrSuperAdmin, async (req, res) => {
  try {
    const { organizations, selectedOrg } = await getSelectedOrganization(req);

    if (!selectedOrg) {
      return res.status(404).send('Client not found.');
    }

    const [sitesResult, cashiersResult] = await Promise.all([
      pool.query(
        `
          SELECT id, name
          FROM sites
          WHERE organization_id = $1
            AND active = TRUE
          ORDER BY name
        `,
        [selectedOrg.id]
      ),
      pool.query(
        `
          SELECT
            u.id,
            u.full_name,
            u.username,
            u.active,
            u.last_login_at,
            u.created_at,
            s.name AS site_name,
            COUNT(vs.id) FILTER (
              WHERE (vs.issued_at AT TIME ZONE 'Africa/Dar_es_Salaam')::date = (NOW() AT TIME ZONE 'Africa/Dar_es_Salaam')::date
                AND vs.sale_status = 'issued'
            )::INTEGER AS sold_today,
            COALESCE(
              SUM(vs.sale_price_tzs) FILTER (
                WHERE (vs.issued_at AT TIME ZONE 'Africa/Dar_es_Salaam')::date = (NOW() AT TIME ZONE 'Africa/Dar_es_Salaam')::date
                  AND vs.sale_status = 'issued'
              ),
              0
            )::BIGINT AS expected_cash_today
          FROM platform_users u
          JOIN sites s ON s.id = u.site_id
          LEFT JOIN voucher_sales vs ON vs.cashier_user_id = u.id
          WHERE u.organization_id = $1
            AND u.role = 'cashier'
          GROUP BY u.id, s.name
          ORDER BY u.active DESC, u.full_name, u.id
        `,
        [selectedOrg.id]
      )
    ]);

    return renderAdmin(req, res, 'admin/cashiers', {
      titleKey: 'cashier.manageTitle',
      organizations,
      selectedOrg,
      sites: sitesResult.rows,
      cashiers: cashiersResult.rows,
      created: String(req.query.created || '') === '1',
      updated: String(req.query.updated || '') === '1'
    });
  } catch (error) {
    console.error('CASHIER MANAGEMENT ERROR:', error);
    return res.status(500).send('Unable to load cashiers.');
  }
});


const cashierSettlement = require('../services/cashier-settlement-service');

router.get('/cashiers/:id/settlement', requireOwnerOrSuperAdmin, async (req,res) => {
  try {
    const {organizations,selectedOrg}=await getSelectedOrganization(req);
    if (!selectedOrg) return res.status(404).send('Business not found.');
    const ledger=await cashierSettlement.getLedger({user:req.authUser,organizationId:selectedOrg.id,cashierId:req.params.id,page:req.query.page});
    return renderAdmin(req,res,'admin/cashier-settlement',{title:'Cashier settlement',organizations,selectedOrg,
      ...ledger, requestKey:crypto.randomUUID(),
      entries:ledger.entries?.map(e=>({...e,kind_label:({handover:'Cash received',commission_payment:'Commission paid',offset:'Commission retained'})[e.kind] || e.kind,requestKey:crypto.randomUUID()})),
      saved:req.query.saved==='1'});
  } catch(error) {
    console.error('CASHIER SETTLEMENT:',error.code || error.statusCode || 'unknown');
    return res.status(error.statusCode || 500).send(error.statusCode ? error.message : 'Unable to load settlement.');
  }
});

router.post('/cashiers/:id/settlement', requireOwnerOrSuperAdmin, async (req,res) => {
  try {
    const {selectedOrg}=await getSelectedOrganization(req);
    if (!selectedOrg) return res.status(404).send('Business not found.');
    const args={user:req.authUser,organizationId:selectedOrg.id,cashierId:req.params.id,
      rate:req.body.rate,openingCash:req.body.openingCash,openingCommission:req.body.openingCommission,
      notes:req.body.notes,kind:req.body.kind,amount:req.body.amount,occurredOn:req.body.occurredOn,
      requestKey:req.body.requestKey,reversesId:req.body.reversesId};
    if (req.body.kind==='open') await cashierSettlement.openAccount(args);
    else await cashierSettlement.recordEntry(args);
    return res.redirect(303,'/admin/cashiers/'+Number(req.params.id)+'/settlement?org='+selectedOrg.id+'&saved=1');
  } catch(error) {
    console.error('CASHIER SETTLEMENT WRITE:',error.code || error.statusCode || 'unknown');
    return res.status(error.statusCode || 500).send(error.statusCode ? error.message : 'Unable to save settlement.');
  }
});

router.post('/cashiers', requireOwnerOrSuperAdmin, async (req, res) => {
  try {
    const { selectedOrg } = await getSelectedOrganization(req);
    const fullName = String(req.body.fullName || '').trim();
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    const siteId = Number(req.body.siteId);

    if (!selectedOrg || !fullName || !username || !siteId) {
      return res.status(400).send('Name, username and site are required.');
    }

    if (password.length < 8 || password.length > 128) {
      return res.status(400).send('Password must be between 8 and 128 characters.');
    }

    const siteResult = await pool.query(
      `
        SELECT id
        FROM sites
        WHERE id = $1
          AND organization_id = $2
          AND active = TRUE
        LIMIT 1
      `,
      [siteId, selectedOrg.id]
    );

    if (!siteResult.rows[0]) {
      return res.status(400).send('Invalid cashier site.');
    }

    await createCashier({
      organizationId: selectedOrg.id,
      siteId,
      fullName,
      username,
      password
    });

    return res.redirect(
      '/admin/cashiers?org=' +
      selectedOrg.id +
      '&created=1'
    );
  } catch (error) {
    console.error('CREATE CASHIER ERROR:', error);

    if (error.code === '23505') {
      return res.status(409).send('That username is already in use.');
    }

    return res.status(500).send('Unable to create cashier.');
  }
});

router.post('/cashiers/:id/toggle', requireOwnerOrSuperAdmin, async (req, res) => {
  try {
    const { selectedOrg } = await getSelectedOrganization(req);
    const cashierId = Number(req.params.id);
    const active = String(req.body.active || '') === 'true';

    const result = await pool.query(
      `
        UPDATE platform_users
        SET
          active = $3,
          updated_at = NOW()
        WHERE id = $1
          AND organization_id = $2
          AND role = 'cashier'
        RETURNING id
      `,
      [cashierId, selectedOrg.id, active]
    );

    if (!result.rows[0]) {
      return res.status(404).send('Cashier not found.');
    }

    return res.redirect(
      '/admin/cashiers?org=' +
      selectedOrg.id +
      '&updated=1'
    );
  } catch (error) {
    console.error('UPDATE CASHIER ERROR:', error);
    return res.status(500).send('Unable to update cashier.');
  }
});

router.get('/dashboard/data', async (req, res) => {
  try {
    const { selectedOrg } = await getSelectedOrganization(req);

    if (!selectedOrg) {
      return res.status(404).json({
        success: false,
        error: 'Client not found'
      });
    }

    const dashboard = await loadDashboardData(selectedOrg.id);

    return res.json({
      success: true,
      ...dashboard
    });
  } catch (error) {
    console.error('ADMIN DASHBOARD DATA ERROR:', error);

    return res.status(502).json({
      success: false,
      error: 'Unable to refresh dashboard right now.'
    });
  }
});

router.get('/', async (req, res) => {
  try {
    const { organizations, selectedOrg } = await getSelectedOrganization(req);

    if (!selectedOrg) {
      return renderAdmin(req, res, 'admin/dashboard', {
        titleKey: 'dashboard.title',
        organizations,
        selectedOrg: null,
        dashboard: null
      });
    }

    const dashboard = await loadDashboardData(selectedOrg.id);

    return renderAdmin(req, res, 'admin/dashboard', {
      titleKey: 'dashboard.title',
      organizations,
      selectedOrg,
      dashboard,
      voucherFeatureUpdated:
        String(req.query.voucherFeature || '') === 'enabled'
          ? 'enabled'
          : String(req.query.voucherFeature || '') === 'disabled'
            ? 'disabled'
            : null
    });
  } catch (error) {
    console.error('ADMIN DASHBOARD ERROR:', error);
    res.status(500).send('Unable to load admin dashboard.');
  }
});

router.get('/clients/new', requireSuperAdmin, async (req, res) => {
  const organizations = await getOrganizations(req.authUser);

  return renderAdmin(req, res, 'admin/client-new', {
    title: 'Add client',
    organizations,
    selectedOrg: null
  });
});

router.post('/clients', requireSuperAdmin, async (req, res) => {
  const client = await pool.connect();

  try {
    const {
      organizationName,
      ownerName,
      ownerPhone,
      ownerUsername,
      ownerPassword,
      ownerPasswordConfirm
    } = req.body;

    const orgName = String(organizationName || '').trim();
    const contactName = String(ownerName || '').trim();

    if (!orgName || !contactName || !ownerUsername || !ownerPassword) {
      return res.status(400).send(
        'Business name, owner name, owner username and owner password are required.'
      );
    }

    if (
      String(ownerPassword).length < 8 ||
      String(ownerPassword).length > 128
    ) {
      return res.status(400).send(
        'Owner password must be between 8 and 128 characters.'
      );
    }

    if (ownerPassword !== ownerPasswordConfirm) {
      return res.status(400).send('Owner passwords do not match.');
    }

    const baseSlug = slugify(orgName) || 'client';
    const suffix = crypto.randomBytes(2).toString('hex');
    const orgSlug = `${baseSlug}-${suffix}`;

    await client.query('BEGIN');

    const orgResult = await client.query(
      `
        INSERT INTO organizations (
          name,
          slug,
          owner_name,
          owner_phone
        )
        VALUES ($1, $2, $3, $4)
        RETURNING *
      `,
      [orgName, orgSlug, contactName, ownerPhone || null]
    );

    const organization = orgResult.rows[0];

    await createClientOwner({
      db: client,
      organizationId: organization.id,
      fullName: contactName,
      username: ownerUsername,
      password: ownerPassword
    });

    await client.query('COMMIT');

    res.redirect('/admin?org=' + organization.id);
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('ADMIN CREATE CLIENT ERROR:', error);

    if (error.code === '23505') {
      return res.status(409).send('That owner username is already in use.');
    }

    res.status(500).send('Unable to create client.');
  } finally {
    client.release();
  }
});

router.post(
  '/organizations/:id/features/vouchers',
  requireSuperAdmin,
  async (req, res) => {
    try {
      const organizationId = Number(req.params.id);
      const enabled =
        String(req.body.enabled || '').toLowerCase() === 'true' ||
        String(req.body.enabled || '') === '1' ||
        String(req.body.enabled || '').toLowerCase() === 'on';

      if (!organizationId) {
        return res.status(400).send('Invalid client.');
      }

      const updated = await pool.query(
        `
          UPDATE organizations
          SET
            vouchers_enabled = $2,
            voucher_portal_enabled = CASE
              WHEN $2 = FALSE THEN FALSE
              ELSE voucher_portal_enabled
            END,
            updated_at = NOW()
          WHERE id = $1
            AND active = TRUE
          RETURNING id
        `,
        [organizationId, enabled]
      );

      if (!updated.rows[0]) {
        return res.status(404).send('Client not found.');
      }

      return res.redirect(
        '/admin?org=' +
          organizationId +
          '&voucherFeature=' +
          (enabled ? 'enabled' : 'disabled')
      );
    } catch (error) {
      console.error('ADMIN VOUCHER FEATURE UPDATE ERROR:', error);
      return res.status(500).send('Unable to update voucher feature.');
    }
  }
);

router.post(
  '/organizations/:id/features/voucher-portal',
  requireSuperAdmin,
  async (req, res) => {
    try {
      const organizationId = Number(req.params.id);
      const enabled =
        String(req.body.enabled || '').toLowerCase() === 'true' ||
        String(req.body.enabled || '') === '1' ||
        String(req.body.enabled || '').toLowerCase() === 'on';

      if (!organizationId) {
        return res.status(400).send('Invalid client.');
      }

      const updated = await pool.query(
        `
          UPDATE organizations
          SET
            voucher_portal_enabled = $2,
            updated_at = NOW()
          WHERE id = $1
            AND active = TRUE
            AND vouchers_enabled = TRUE
          RETURNING id
        `,
        [organizationId, enabled]
      );

      if (!updated.rows[0]) {
        return res.status(409).send(
          'Enable voucher management before enabling voucher redemption.'
        );
      }

      return res.redirect(
        '/admin/vouchers?org=' +
          organizationId +
          '&portal=' +
          (enabled ? 'enabled' : 'disabled')
      );
    } catch (error) {
      console.error('ADMIN VOUCHER PORTAL UPDATE ERROR:', error);
      return res.status(500).send('Unable to update voucher portal.');
    }
  }
);

router.get('/vouchers', async (req, res) => {
  try {
    const { organizations, selectedOrg } = await getSelectedOrganization(req);

    return await renderVoucherAdmin({
      req,
      res,
      organizations,
      selectedOrg
    });
  } catch (error) {
    console.error('ADMIN VOUCHERS ERROR:', error);

    if (error.statusCode === 404) {
      return res.status(404).send('Not found.');
    }

    return res.status(500).send('Unable to load vouchers.');
  }
});

router.post('/vouchers/batches', async (req, res) => {
  try {
    const { organizations, selectedOrg } = await getSelectedOrganization(req);

    ensureVoucherFeatureEnabled(selectedOrg);

    const created = await createVoucherBatch({
      organizationId: selectedOrg.id,
      siteId: Number(req.body.siteId),
      packageId: Number(req.body.packageId),
      quantity: req.body.quantity,
      redeemableUntil: req.body.redeemableUntil,
      createdByUserId: req.authUser.id
    });

    return res.redirect(
      '/admin/vouchers/batches/' +
        created.batch.id +
        '?org=' +
        selectedOrg.id +
        '&created=1'
    );
  } catch (error) {
    console.error('ADMIN VOUCHER BATCH CREATE ERROR:', error);

    if (error.statusCode === 404) {
      return res.status(404).send('Not found.');
    }

    try {
      const { organizations, selectedOrg } = await getSelectedOrganization(req);

      return await renderVoucherAdmin({
        req,
        res: res.status(400),
        organizations,
        selectedOrg,
        error: error.message
      });
    } catch (renderError) {
      console.error('ADMIN VOUCHER ERROR RENDER FAILED:', renderError);
      return res.status(400).send('Unable to create voucher batch.');
    }
  }
});

router.post('/vouchers/batches/:id/cancel', async (req, res) => {
  try {
    const { selectedOrg } = await getSelectedOrganization(req);

    ensureVoucherFeatureEnabled(selectedOrg);

    await cancelVoucherBatch({
      organizationId: selectedOrg.id,
      batchId: Number(req.params.id)
    });

    return res.redirect(
      '/admin/vouchers/batches/' +
        encodeURIComponent(req.params.id) +
        '?org=' +
        encodeURIComponent(selectedOrg.id) +
        '&cancelled=1'
    );
  } catch (error) {
    console.error('ADMIN VOUCHER BATCH CANCEL ERROR:', error);
    return res.status(error.statusCode || 400).send(error.message);
  }
});

router.post('/vouchers/:id/cancel', async (req, res) => {
  try {
    const { selectedOrg } = await getSelectedOrganization(req);
    const batchId = Number(req.body.batchId);

    ensureVoucherFeatureEnabled(selectedOrg);

    await cancelVoucher({
      organizationId: selectedOrg.id,
      voucherId: Number(req.params.id)
    });

    return res.redirect(
      '/admin/vouchers/batches/' +
        encodeURIComponent(batchId) +
        '?org=' +
        encodeURIComponent(selectedOrg.id) +
        '&voucherCancelled=1'
    );
  } catch (error) {
    console.error('ADMIN VOUCHER CANCEL ERROR:', error);
    return res.status(error.statusCode || 400).send(error.message);
  }
});

router.get('/vouchers/batches/:id', async (req, res) => {
  try {
    const { organizations, selectedOrg } = await getSelectedOrganization(req);

    ensureVoucherFeatureEnabled(selectedOrg);

    const batchView = await getVoucherBatch({
      organizationId: selectedOrg.id,
      batchId: Number(req.params.id),
      includeCodes: true
    });

    if (!batchView) {
      return res.status(404).send('Voucher batch not found.');
    }

    return renderAdmin(req, res, 'admin/voucher-batch', {
      titleKey: 'vouchers.batchTitle',
      organizations,
      selectedOrg,
      batch: batchView.batch,
      vouchers: batchView.vouchers,
      created: String(req.query.created || '') === '1',
      cancelled: String(req.query.cancelled || '') === '1',
      voucherCancelled:
        String(req.query.voucherCancelled || '') === '1'
    });
  } catch (error) {
    console.error('ADMIN VOUCHER BATCH ERROR:', error);

    if (error.statusCode === 404) {
      return res.status(404).send('Not found.');
    }

    return res.status(500).send('Unable to load voucher batch.');
  }
});

router.get('/vouchers/batches/:id/export.csv', async (req, res) => {
  try {
    const { selectedOrg } = await getSelectedOrganization(req);

    ensureVoucherFeatureEnabled(selectedOrg);

    const batchView = await getVoucherBatch({
      organizationId: selectedOrg.id,
      batchId: Number(req.params.id),
      includeCodes: true
    });

    if (!batchView) {
      return res.status(404).send('Voucher batch not found.');
    }

    const rows = [
      ['Code', 'Status', 'Site', 'Package', 'Duration seconds', 'Redeemable until'],
      ...batchView.vouchers.map((voucher) => [
        voucher.code,
        voucher.status,
        batchView.batch.site_name,
        batchView.batch.package_name_snapshot,
        batchView.batch.package_duration_seconds_snapshot,
        batchView.batch.redeemable_until
          ? new Date(batchView.batch.redeemable_until).toISOString()
          : ''
      ])
    ];

    const csv =
      rows.map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
    const safeReference = String(batchView.batch.batch_reference || 'vouchers')
      .replace(/[^A-Za-z0-9_-]/g, '_');

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="' + safeReference + '.csv"'
    );

    return res.send('\uFEFF' + csv);
  } catch (error) {
    console.error('ADMIN VOUCHER CSV ERROR:', error);

    if (error.statusCode === 404) {
      return res.status(404).send('Not found.');
    }

    return res.status(500).send('Unable to export vouchers.');
  }
});

router.get('/integrations/omada', requireSuperAdmin, async (req, res) => {
  const { organizations, selectedOrg } = await getSelectedOrganization(req);

  const integration = {
    enabled: omada.configured(),
    connected: false,
    controllerVersion: null,
    sitesVisible: null,
    error: null
  };

  if (integration.enabled) {
    try {
      const info = await omada.getControllerInfo();
      await omada.getAccessToken();
      const remoteSites = await omada.listSites();

      integration.connected = true;
      integration.controllerVersion = info.controllerVersion;
      integration.sitesVisible = remoteSites.length;
    } catch (error) {
      integration.error = error.message;
    }
  }

  return renderAdmin(req, res, 'admin/omada-integration', {
    title: 'Omada integration',
    organizations,
    selectedOrg,
    integration
  });
});

router.post('/integrations/omada/test', requireSuperAdmin, async (req, res) => {
  try {
    await omada.getAccessToken({ force: true });
    await omada.listSites();
    res.redirect('/admin/integrations/omada?tested=1');
  } catch (error) {
    console.error('OMADA INTEGRATION TEST ERROR:', error);
    res.redirect(
      '/admin/integrations/omada?error=' +
      encodeURIComponent(error.message)
    );
  }
});

router.get('/sites', async (req, res) => {
  try {
    const { organizations, selectedOrg } = await getSelectedOrganization(req);

    const sites = selectedOrg
      ? (
          await pool.query(
            `
              SELECT
                s.id,
                s.name,
                s.slug,
                s.brand_name,
                s.support_phone,
                s.primary_color,
                s.external_portal_site_id,
                s.portal_key,
                s.portal_connected_at,
                s.last_portal_seen_at,
                s.omada_device_username,
                s.omada_device_password_enc,
                s.omada_provisioned_at,
                s.omada_sync_error,
                s.omada_auto_adopt,
                s.active,
                COUNT(nd.id)::INTEGER AS device_count
              FROM sites s
              LEFT JOIN network_devices nd ON nd.site_id = s.id
              WHERE s.organization_id = $1
                AND s.active = TRUE
              GROUP BY s.id
              ORDER BY s.name
            `,
            [selectedOrg.id]
          )
        ).rows
      : [];

    const sitesWithKeys = await ensurePortalKeys(sites);
    const publicBaseUrl = getPublicBaseUrl(req);
    const informHost = getInformHost();

    const claims = selectedOrg
      ? (
          await pool.query(
            `
              SELECT
                c.id,
                c.site_id,
                c.ap_mac,
                c.status,
                c.last_error,
                c.expires_at,
                c.last_checked_at,
                c.adopted_at,
                c.created_at
              FROM omada_device_claims c
              JOIN sites s ON s.id = c.site_id
              WHERE s.organization_id = $1
              ORDER BY c.created_at DESC
            `,
            [selectedOrg.id]
          )
        ).rows
      : [];

    const supportUpdatedSiteId =
      Number(req.query.supportUpdated) || null;
    const nameUpdatedSiteId =
      Number(req.query.nameUpdated) || null;
    const siteViews = [];

    for (const site of sitesWithKeys) {
      let credentials = null;
      let credentialError = null;

      if (
        site.omada_device_username &&
        site.omada_device_password_enc
      ) {
        try {
          credentials = await getDeviceCredentials(site.id);
        } catch (error) {
          credentialError = error.message;
        }
      }

      let radioCapabilities = null;
      let wifiNetworks = [];
      const wifiErrors = [];

      if (site.external_portal_site_id) {
        try {
          wifiNetworks = await listSiteWifiNetworks(site.id);
        } catch (error) {
          wifiErrors.push('Unable to read WiFi networks: ' + error.message);
        }

        if (Number(site.device_count) > 0) {
          try {
            radioCapabilities = await detectSiteRadioCapabilities(site.id);
          } catch (error) {
            wifiErrors.push('Unable to detect AP radios: ' + error.message);
          }
        }
      }

      siteViews.push({
        ...site,
        setup_url: `${publicBaseUrl}/portal/setup/${site.portal_key}`,
        omada_provisioned: Boolean(site.external_portal_site_id),
        omada_connected: Boolean(site.external_portal_site_id),
        inform_host: informHost,
        device_username: credentials?.username || null,
        device_password: credentials?.password || null,
        credential_error: credentialError,
        radio_capabilities: radioCapabilities,
        wifi_networks: wifiNetworks,
        wifi_error: wifiErrors.join(' '),
        support_updated:
          supportUpdatedSiteId === Number(site.id),
        name_updated:
          nameUpdatedSiteId === Number(site.id),
        claims: claims.filter(
          (claim) => Number(claim.site_id) === Number(site.id)
        )
      });
    }

    const deviceSearch = String(req.query.deviceSearch || '')
      .trim()
      .slice(0, 100);
    const deviceSiteId = Number(req.query.deviceSiteId) || null;
    const deviceStatus = ['active', 'inactive'].includes(
      String(req.query.deviceStatus || '')
    )
      ? String(req.query.deviceStatus)
      : '';
    const devicePage = getPage(req.query.devicePage);

    let devices = [];
    let deviceTotal = 0;

    if (selectedOrg) {
      const values = [
        selectedOrg.id,
        deviceSearch,
        deviceSiteId,
        deviceStatus
      ];

      const where = `
        s.organization_id = $1
        AND (
          $2::text = ''
          OR nd.name ILIKE '%' || $2 || '%'
          OR COALESCE(nd.ap_mac, '') ILIKE '%' || $2 || '%'
          OR COALESCE(nd.model, '') ILIKE '%' || $2 || '%'
          OR COALESCE(nd.management_ip::text, '') ILIKE '%' || $2 || '%'
        )
        AND ($3::bigint IS NULL OR nd.site_id = $3)
        AND (
          $4::text = ''
          OR ($4 = 'active' AND nd.active = TRUE)
          OR ($4 = 'inactive' AND nd.active = FALSE)
        )
      `;

      const countResult = await pool.query(
        `
          SELECT COUNT(*)::INTEGER AS total
          FROM network_devices nd
          JOIN sites s ON s.id = nd.site_id
          WHERE ${where}
        `,
        values
      );

      deviceTotal = countResult.rows[0]?.total || 0;
      const paginationPreview = buildPagination({
        page: devicePage,
        total: deviceTotal,
        basePath: '/admin/sites',
        pageParam: 'devicePage'
      });
      const offset =
        (paginationPreview.page - 1) * ADMIN_PAGE_SIZE;

      devices = (
        await pool.query(
          `
            SELECT
              nd.id,
              nd.site_id,
              nd.name,
              nd.nas_identifier,
              nd.brand,
              nd.model,
              nd.management_ip,
              nd.ap_mac,
              nd.device_type,
              nd.ssid_name,
              nd.last_seen_at,
              nd.active,
              s.name AS site_name
            FROM network_devices nd
            JOIN sites s ON s.id = nd.site_id
            WHERE ${where}
            ORDER BY s.name, nd.name
            LIMIT $5 OFFSET $6
          `,
          [...values, ADMIN_PAGE_SIZE, offset]
        )
      ).rows;
    }

    const deviceSiteOptions = sitesWithKeys.map((site) => ({
      id: site.id,
      name: site.name,
      selected: deviceSiteId === Number(site.id)
    }));

    const deviceStatusOptions = [
      { value: '', label: req.t('common.allStatuses') },
      { value: 'active', label: req.t('common.active') },
      { value: 'inactive', label: req.t('common.inactive') }
    ].map((option) => ({
      ...option,
      selected: option.value === deviceStatus
    }));

    const devicePagination = buildPagination({
      page: devicePage,
      total: deviceTotal,
      basePath: '/admin/sites',
      pageParam: 'devicePage',
      query: {
        org: selectedOrg?.id,
        deviceSearch,
        deviceSiteId: deviceSiteId || '',
        deviceStatus
      }
    });

    return renderAdmin(req, res, 'admin/sites', {
      titleKey: 'sites.title',
      organizations,
      selectedOrg,
      sites: siteViews,
      devices,
      deviceSiteOptions,
      deviceStatusOptions,
      deviceFilters: {
        search: deviceSearch,
        siteId: deviceSiteId,
        status: deviceStatus
      },
      devicePagination,
      omadaApiEnabled: omada.configured()
    });
  } catch (error) {
    console.error('ADMIN SITES ERROR:', error);
    res.status(500).send('Unable to load sites.');
  }
});

router.post('/sites', async (req, res) => {
  try {
    const { selectedOrg } = await getSelectedOrganization(req);

    if (!selectedOrg) {
      return res.status(400).send('Create or select a client first.');
    }

    const siteName = String(req.body.siteName || '').trim();
    const brandName = String(req.body.brandName || '').trim();
    const supportPhone = String(req.body.supportPhone || '').trim();
    const primaryColor = String(req.body.primaryColor || '#0B6B47').trim();
    const portalKey = createPortalKey();

    if (!siteName) {
      return res.status(400).send('Site name is required.');
    }

    const suffix = crypto.randomBytes(2).toString('hex');
    const siteSlug = `${slugify(siteName) || 'site'}-${suffix}`;

    const created = await pool.query(
      `
        INSERT INTO sites (
          organization_id,
          name,
          slug,
          brand_name,
          support_phone,
          primary_color,
          portal_key
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        RETURNING id
      `,
      [
        selectedOrg.id,
        siteName,
        siteSlug,
        brandName || siteName + ' WiFi',
        supportPhone || null,
        primaryColor || '#0B6B47',
        portalKey
      ]
    );

    const siteId = created.rows[0].id;

    if (omada.configured()) {
      try {
        await provisionSite(siteId);
      } catch (error) {
        console.error('OMADA SITE PROVISION ERROR:', error);
        await recordProvisionError(siteId, error);
      }
    }

    res.redirect('/admin/sites?org=' + selectedOrg.id);
  } catch (error) {
    console.error('ADMIN SITE CREATE ERROR:', error);

    if (error.code === '23505') {
      return res.status(409).send(
        'Unable to create a unique site. Please retry.'
      );
    }

    res.status(500).send('Unable to create site.');
  }
});

router.post('/sites/:id/name', async (req, res) => {
  try {
    const { selectedOrg } = await getSelectedOrganization(req);
    const siteId = Number(req.params.id);
    const siteName = String(req.body.siteName || '')
      .trim()
      .replace(/\s+/g, ' ');

    if (!selectedOrg || !siteId) {
      return res.status(400).send('Invalid site.');
    }

    if (siteName.length < 2 || siteName.length > 100) {
      return res.status(400).send(req.t('sites.invalidSiteName'));
    }

    const result = await pool.query(
      `
        UPDATE sites
        SET
          name = $3,
          brand_name = $3,
          updated_at = NOW()
        WHERE id = $1
          AND organization_id = $2
          AND active = TRUE
        RETURNING id
      `,
      [siteId, selectedOrg.id, siteName]
    );

    if (!result.rows[0]) {
      return res.status(404).send('Site not found.');
    }

    return res.redirect(
      '/admin/sites?org=' +
      encodeURIComponent(selectedOrg.id) +
      '&nameUpdated=' +
      encodeURIComponent(siteId)
    );
  } catch (error) {
    console.error('ADMIN SITE NAME UPDATE ERROR:', error);
    return res.status(500).send('Unable to update site name.');
  }
});

router.post('/sites/:id/support-phone', async (req, res) => {
  try {
    const { selectedOrg } = await getSelectedOrganization(req);
    const siteId = Number(req.params.id);
    const supportPhone = String(req.body.supportPhone || '').trim();

    if (!selectedOrg || !siteId) {
      return res.status(400).send('Invalid site.');
    }

    const digits = supportPhone.replace(/\D/g, '');
    const validTanzanianPhone =
      /^0[67]\d{8}$/.test(digits) ||
      /^255[67]\d{8}$/.test(digits);

    if (!validTanzanianPhone) {
      return res.status(400).send(req.t('sites.invalidSupport'));
    }

    const result = await pool.query(
      `
        UPDATE sites
        SET
          support_phone = $3,
          updated_at = NOW()
        WHERE id = $1
          AND organization_id = $2
          AND active = TRUE
        RETURNING id
      `,
      [siteId, selectedOrg.id, supportPhone]
    );

    if (!result.rows[0]) {
      return res.status(404).send('Site not found.');
    }

    return res.redirect(
      '/admin/sites?org=' +
      encodeURIComponent(selectedOrg.id) +
      '&supportUpdated=' +
      encodeURIComponent(siteId)
    );
  } catch (error) {
    console.error('ADMIN SITE SUPPORT PHONE UPDATE ERROR:', error);
    return res.status(500).send('Unable to update support phone.');
  }
});

router.post('/sites/:id/omada/provision', async (req, res) => {
  try {
    const { selectedOrg } = await getSelectedOrganization(req);
    const siteId = Number(req.params.id);

    if (!selectedOrg || !siteId) {
      return res.status(400).send('Invalid site.');
    }

    const owned = await pool.query(
      `
        SELECT id
        FROM sites
        WHERE id = $1
          AND organization_id = $2
          AND active = TRUE
        LIMIT 1
      `,
      [siteId, selectedOrg.id]
    );

    if (!owned.rows[0]) {
      return res.status(404).send('Site not found.');
    }

    try {
      await provisionSite(siteId);
    } catch (error) {
      await recordProvisionError(siteId, error);
      throw error;
    }

    res.redirect('/admin/sites?org=' + selectedOrg.id);
  } catch (error) {
    console.error('OMADA PROVISION RETRY ERROR:', error);
    res.status(500).send(
      'Unable to provision the Omada site: ' + error.message
    );
  }
});

router.post('/sites/:id/omada/claim', async (req, res) => {
  try {
    const { selectedOrg } = await getSelectedOrganization(req);
    const siteId = Number(req.params.id);

    if (!selectedOrg || !siteId) {
      return res.status(400).send('Invalid site.');
    }

    const owned = await pool.query(
      `
        SELECT id
        FROM sites
        WHERE id = $1
          AND organization_id = $2
          AND active = TRUE
        LIMIT 1
      `,
      [siteId, selectedOrg.id]
    );

    if (!owned.rows[0]) {
      return res.status(404).send('Site not found.');
    }

    await createDeviceClaim({
      siteId,
      apMac: req.body.apMac,
      localUsername: req.body.localUsername,
      localPassword: req.body.localPassword
    });

    res.redirect('/admin/sites?org=' + selectedOrg.id);
  } catch (error) {
    console.error('OMADA DEVICE CLAIM ERROR:', error);
    res.status(400).send('Unable to claim AP: ' + error.message);
  }
});

router.post('/sites/:id/wifi-networks', async (req, res) => {
  try {
    const { selectedOrg } = await getSelectedOrganization(req);
    const siteId = Number(req.params.id);

    if (!selectedOrg || !siteId) {
      return res.status(400).send('Invalid site.');
    }

    const owned = await pool.query(
      `
        SELECT id
        FROM sites
        WHERE id = $1
          AND organization_id = $2
          AND active = TRUE
        LIMIT 1
      `,
      [siteId, selectedOrg.id]
    );

    if (!owned.rows[0]) {
      return res.status(404).send('Site not found.');
    }

    await createSiteWifiNetwork({
      siteId,
      ssidName: req.body.ssidName,
      bandPreference: req.body.bandPreference || 'auto'
    });

    res.redirect('/admin/sites?org=' + selectedOrg.id);
  } catch (error) {
    console.error('OMADA WIFI CREATE ERROR:', error);
    res.status(400).send('Unable to create WiFi network: ' + error.message);
  }
});

router.post('/sites/:id/wifi-networks/:ssidId/rename', async (req, res) => {
  try {
    const { selectedOrg } = await getSelectedOrganization(req);
    const siteId = Number(req.params.id);

    if (!selectedOrg || !siteId) {
      return res.status(400).send('Invalid site.');
    }

    const owned = await pool.query(
      `
        SELECT id
        FROM sites
        WHERE id = $1
          AND organization_id = $2
          AND active = TRUE
        LIMIT 1
      `,
      [siteId, selectedOrg.id]
    );

    if (!owned.rows[0]) {
      return res.status(404).send('Site not found.');
    }

    await renameSiteWifiNetwork({
      siteId,
      wlanId: req.body.wlanId,
      ssidId: req.params.ssidId,
      ssidName: req.body.ssidName
    });

    res.redirect('/admin/sites?org=' + selectedOrg.id);
  } catch (error) {
    console.error('OMADA WIFI RENAME ERROR:', error);
    res.status(400).send('Unable to rename WiFi network: ' + error.message);
  }
});

const formatPackageDuration = (seconds) => {
  const value = Number(seconds);

  if (!Number.isFinite(value) || value <= 0) return '—';

  if (value % 86400 === 0) {
    const days = value / 86400;
    return days === 1 ? '1 day' : `${days} days`;
  }

  if (value % 3600 === 0) {
    const hours = value / 3600;
    return hours === 1 ? '1 hour' : `${hours} hours`;
  }

  if (value % 60 === 0) {
    const minutes = value / 60;
    return minutes === 1 ? '1 minute' : `${minutes} minutes`;
  }

  return `${value} sec`;
};

const splitPackageDuration = (seconds) => {
  const value = Number(seconds);

  if (!Number.isFinite(value) || value <= 0) {
    return { value: 1, unit: 'minutes' };
  }

  if (value % 86400 === 0) {
    return { value: value / 86400, unit: 'days' };
  }

  if (value % 3600 === 0) {
    return { value: value / 3600, unit: 'hours' };
  }

  return { value: Math.max(1, Math.round(value / 60)), unit: 'minutes' };
};

router.get('/packages', async (req, res) => {
  try {
    const { organizations, selectedOrg } = await getSelectedOrganization(req);
    const search = String(req.query.search || '').trim().slice(0, 100);
    const siteId = Number(req.query.siteId) || null;
    const packageStatus = ['active', 'inactive'].includes(
      String(req.query.packageStatus || '')
    )
      ? String(req.query.packageStatus)
      : '';
    const page = getPage(req.query.page);

    const sites = selectedOrg
      ? (
          await pool.query(
            `
              SELECT id, name
              FROM sites
              WHERE organization_id = $1
                AND active = TRUE
              ORDER BY name
            `,
            [selectedOrg.id]
          )
        ).rows.map((site) => ({
          ...site,
          selected: siteId === Number(site.id)
        }))
      : [];

    let packages = [];
    let total = 0;

    if (selectedOrg) {
      const values = [
        selectedOrg.id,
        search,
        siteId,
        packageStatus
      ];

      const where = `
        s.organization_id = $1
        AND p.deleted_at IS NULL
        AND (
          $2::text = ''
          OR p.name ILIKE '%' || $2 || '%'
        )
        AND ($3::bigint IS NULL OR p.site_id = $3)
        AND (
          $4::text = ''
          OR ($4 = 'active' AND p.active = TRUE)
          OR ($4 = 'inactive' AND p.active = FALSE)
        )
      `;

      const countResult = await pool.query(
        `
          SELECT COUNT(*)::INTEGER AS total
          FROM packages p
          JOIN sites s ON s.id = p.site_id
          WHERE ${where}
        `,
        values
      );

      total = countResult.rows[0]?.total || 0;
      const paginationPreview = buildPagination({
        page,
        total,
        basePath: '/admin/packages'
      });
      const offset = (paginationPreview.page - 1) * ADMIN_PAGE_SIZE;

      packages = (
        await pool.query(
          `
            SELECT
              p.id,
              p.name,
              p.price_tzs,
              p.duration_seconds,
              p.active,
              s.name AS site_name
            FROM packages p
            JOIN sites s ON s.id = p.site_id
            WHERE ${where}
            ORDER BY s.name, p.sort_order, p.id
            LIMIT $5 OFFSET $6
          `,
          [...values, ADMIN_PAGE_SIZE, offset]
        )
      ).rows.map((pkg) => {
        const duration = splitPackageDuration(pkg.duration_seconds);

        return {
          ...pkg,
          duration_label: formatPackageDuration(pkg.duration_seconds),
          duration_value: duration.value,
          duration_unit: duration.unit,
          duration_minutes_selected: duration.unit === 'minutes',
          duration_hours_selected: duration.unit === 'hours',
          duration_days_selected: duration.unit === 'days'
        };
      });
    }

    const packageStatusOptions = [
      { value: '', label: req.t('common.allStatuses') },
      { value: 'active', label: req.t('common.active') },
      { value: 'inactive', label: req.t('common.inactive') }
    ].map((option) => ({
      ...option,
      selected: option.value === packageStatus
    }));

    const pagination = buildPagination({
      page,
      total,
      basePath: '/admin/packages',
      query: {
        org: selectedOrg?.id,
        search,
        siteId: siteId || '',
        packageStatus
      }
    });

    return renderAdmin(req, res, 'admin/packages', {
      titleKey: 'packages.title',
      organizations,
      selectedOrg,
      sites,
      packages,
      packageStatusOptions,
      filters: {
        search,
        siteId,
        packageStatus
      },
      pagination
    });
  } catch (error) {
    console.error('ADMIN PACKAGES ERROR:', error);
    res.status(500).send('Unable to load packages.');
  }
});

router.post('/packages', async (req, res) => {
  try {
    const { selectedOrg } = await getSelectedOrganization(req);

    if (!selectedOrg) {
      return res.status(400).send('Create or select a client first.');
    }

    const siteId = Number(req.body.siteId);
    const packageName = String(req.body.packageName || '').trim();
    const priceTzs = Number(req.body.priceTzs);
    const durationValue = Number(req.body.durationValue);
    const durationUnit = String(req.body.durationUnit || 'hours');

    const multipliers = {
      minutes: 60,
      hours: 3600,
      days: 86400
    };

    const multiplier = multipliers[durationUnit];
    const durationSeconds = durationValue * multiplier;

    if (Number.isInteger(priceTzs) && priceTzs < 500) {
      return res.status(400).send('Package price must be at least TZS 500.');
    }

    if (
      !siteId ||
      !packageName ||
      !Number.isInteger(priceTzs) ||
      priceTzs < 500 ||
      !Number.isFinite(durationValue) ||
      durationValue <= 0 ||
      !multiplier
    ) {
      return res.status(400).send('Invalid package details.');
    }

    const siteResult = await pool.query(
      `
        SELECT id
        FROM sites
        WHERE id = $1
          AND organization_id = $2
          AND active = TRUE
        LIMIT 1
      `,
      [siteId, selectedOrg.id]
    );

    if (!siteResult.rows[0]) {
      return res.status(400).send(
        'The selected site does not belong to this client.'
      );
    }

    await pool.query(
      `
        INSERT INTO packages (
          site_id,
          name,
          price_tzs,
          duration_seconds,
          sort_order,
          active
        )
        VALUES (
          $1,
          $2,
          $3,
          $4,
          COALESCE(
            (SELECT MAX(sort_order) + 1 FROM packages WHERE site_id = $1),
            1
          ),
          TRUE
        )
      `,
      [siteId, packageName, priceTzs, Math.round(durationSeconds)]
    );

    res.redirect('/admin/packages?org=' + selectedOrg.id);
  } catch (error) {
    console.error('ADMIN PACKAGE CREATE ERROR:', error);
    res.status(500).send('Unable to create package.');
  }
});

router.post('/packages/:id', async (req, res) => {
  try {
    const { selectedOrg } = await getSelectedOrganization(req);
    const packageId = Number(req.params.id);
    const packageName = String(req.body.packageName || '').trim();
    const priceTzs = Number(req.body.priceTzs);
    const durationValue = Number(req.body.durationValue);
    const durationUnit = String(req.body.durationUnit || 'hours');
    const active = req.body.active === 'on';

    const multipliers = {
      minutes: 60,
      hours: 3600,
      days: 86400
    };

    const multiplier = multipliers[durationUnit];
    const durationSeconds = durationValue * multiplier;

    if (
      !selectedOrg ||
      !packageId ||
      !packageName ||
      !Number.isInteger(priceTzs) ||
      priceTzs < 500 ||
      !Number.isFinite(durationValue) ||
      durationValue <= 0 ||
      !multiplier
    ) {
      return res.status(400).send('Invalid package details.');
    }

    const updated = await pool.query(
      `
        UPDATE packages p
        SET
          name = $1,
          price_tzs = $2,
          duration_seconds = $3,
          active = $4,
          updated_at = NOW()
        FROM sites s
        WHERE p.id = $5
          AND p.deleted_at IS NULL
          AND s.id = p.site_id
          AND s.organization_id = $6
        RETURNING p.id
      `,
      [
        packageName,
        priceTzs,
        Math.round(durationSeconds),
        active,
        packageId,
        selectedOrg.id
      ]
    );

    if (!updated.rows[0]) {
      return res.status(404).send('Package not found.');
    }

    res.redirect('/admin/packages?org=' + selectedOrg.id);
  } catch (error) {
    console.error('ADMIN PACKAGE UPDATE ERROR:', error);
    res.status(500).send('Unable to update package.');
  }
});

router.post('/packages/:id/delete', async (req, res) => {
  try {
    const { selectedOrg } = await getSelectedOrganization(req);
    const packageId = Number(req.params.id);

    if (!selectedOrg || !packageId) {
      return res.status(400).send('Invalid package.');
    }

    const deleted = await pool.query(
      `
        UPDATE packages p
        SET
          active = FALSE,
          deleted_at = NOW(),
          deleted_by_user_id = $3,
          updated_at = NOW()
        FROM sites s
        WHERE p.id = $1
          AND p.deleted_at IS NULL
          AND s.id = p.site_id
          AND s.organization_id = $2
        RETURNING p.id
      `,
      [packageId, selectedOrg.id, req.authUser.id]
    );

    if (!deleted.rows[0]) {
      return res.status(404).send('Package not found.');
    }

    res.redirect('/admin/packages?org=' + selectedOrg.id);
  } catch (error) {
    console.error('ADMIN PACKAGE DELETE ERROR:', error);
    res.status(500).send('Unable to delete package.');
  }
});

router.get('/sales-analytics', requireOwnerOrSuperAdmin, async (req, res) => {
  try {
    const { organizations, selectedOrg } = await getSelectedOrganization(req);
    const base = { titleKey: 'analytics.title', organizations, selectedOrg };
    if (!selectedOrg) return renderAdmin(req, res, 'admin/sales-analytics', base);
    let range;
    let rangeError = false;
    try {
      range = resolveAnalyticsRange(req.query);
    } catch (error) {
      if (error.statusCode !== 400) throw error;
      rangeError = true;
      range = resolveAnalyticsRange();
    }
    const analytics = await getSalesAnalytics({ user: req.authUser, organizationId: selectedOrg.id, range });
    const names = {
      gateway: req.t('sales.source.gateway'),
      admin: req.t('analytics.adminVouchers'),
      cashiers: req.t('analytics.allCashiers'),
      total: req.t('sales.totalSales')
    };
    analytics.sources = analytics.sources.map(source => ({
      ...source,
      name: names[source.kind] || source.name || req.t('role.cashier') + ' #' + source.id.split(':')[1],
      isCashier: source.kind === 'cashier',
      hasCommission: source.kind === 'cashier' && source.trackedCount > 0
    }));
    const chartData = JSON.stringify({
      buckets: analytics.buckets, sources: analytics.sources, grain: range.grain, names,
      labels: {
        empty: req.t('analytics.noSelection'), selected: req.t('analytics.selectedSales'),
        noSales: req.t('analytics.noSales'), period: req.t('reports.period')
      },
      locale: req.language === 'sw' ? 'sw-TZ' : 'en-GB'
    });
    return renderAdmin(req, res.status(rangeError ? 400 : 200), 'admin/sales-analytics', {
      ...base, analytics, range, rangeError, chartData,
      periodOptions: ['last12', 'year', 'last90', 'last30', 'custom'].map(value => ({
        value, label: req.t('analytics.period.' + value), selected: range.period === value
      })),
      grainLabel: req.t('analytics.grain.' + range.grain)
    });
  } catch (error) {
    console.error('SALES ANALYTICS ERROR:', error);
    return res.status(error.statusCode || 500).send('Unable to load sales analytics.');
  }
});

router.get('/reports', requireOwnerOrSuperAdmin, async (req, res) => {
  try {
    const { organizations, selectedOrg } = await getSelectedOrganization(req);

    if (!selectedOrg) {
      return renderAdmin(req, res, 'admin/reports', {
        titleKey: 'reports.title',
        organizations,
        selectedOrg: null
      });
    }

    const { sites } = await getAccountingOptions(selectedOrg.id);
    const requestedSiteId = Number(req.query.siteId) || null;
    const siteId = sites.some((site) => Number(site.id) === requestedSiteId)
      ? requestedSiteId
      : null;
    const range = resolveAccountingRange({
      range: req.query.range,
      from: req.query.from,
      to: req.query.to
    });
    const requestedTab = String(req.query.tab || 'profit').toLowerCase();
    const activeTab = ['profit', 'revenue', 'expenses', 'assets', 'cashflow'].includes(requestedTab)
      ? requestedTab
      : 'profit';

    if (activeTab === 'cashflow') {
      const cashFlow = await getCashFlowReport({organizationId:selectedOrg.id,startDate:range.startDate,endDate:range.endDate});
      return renderAdmin(req,res,'admin/reports',{
        titleKey:'reports.title',organizations,selectedOrg,activeTab,tabCashflow:true,cashFlow,
        filters:{siteId:null,range:buildAccountingRangeView(range)}
      });
    }

    const report = await getAccountingReport({
      organizationId: selectedOrg.id,
      siteId,
      startDate: range.startDate,
      endDate: range.endDate
    });

    const selectedSites = sites.map((site) => ({
      ...site,
      selected: Number(site.id) === Number(siteId)
    }));

    const expenseCategories = report.expenseCategories.map((row) => ({
      ...row,
      label: req.t('expenses.category.' + row.category)
    }));

    const reportSummary = {
      ...report.summary,
      operating_profit_negative: Number(report.summary.operating_profit || 0) < 0,
      operating_profit_positive: Number(report.summary.operating_profit || 0) > 0,
      gross_profit_negative: Number(report.summary.gross_profit || 0) < 0,
      gross_profit_positive: Number(report.summary.gross_profit || 0) > 0,
      bandwidth_has_cost: Number(report.summary.bandwidth_expense || 0) > 0,
      gateway_fees_has_cost: Number(report.summary.gateway_fees || 0) > 0,
      voucher_commission_has_cost:
        Number(report.summary.voucher_commission || 0) > 0,
      operating_expenses_has_cost:
        Number(report.summary.operating_expenses || 0) > 0,
      selling_costs_has_cost: Number(report.summary.selling_costs || 0) > 0
    };

    return renderAdmin(req, res, 'admin/reports', {
      titleKey: 'reports.title',
      organizations,
      selectedOrg,
      report: {
        ...report,
        summary: reportSummary,
        expenseCategories
      },
      sites: selectedSites,
      filters: {
        siteId,
        range: buildAccountingRangeView(range)
      },
      activeTab,
      tabProfit: activeTab === 'profit',
      tabRevenue: activeTab === 'revenue',
      tabExpenses: activeTab === 'expenses',
      tabAssets: activeTab === 'assets'
    });
  } catch (error) {
    console.error('ADMIN REPORTS ERROR:', error);
    return res.status(500).send('Unable to load reports.');
  }
});

router.get('/expenses', requireOwnerOrSuperAdmin, async (req, res) => {
  try {
    const { organizations, selectedOrg } = await getSelectedOrganization(req);

    if (!selectedOrg) {
      return renderAdmin(req, res, 'admin/expenses', {
        titleKey: 'expenses.title',
        organizations,
        selectedOrg: null
      });
    }

    const { sites, cashiers } = await getAccountingOptions(selectedOrg.id);
    const requestedSiteId = Number(req.query.siteId) || null;
    const siteId = sites.some((site) => Number(site.id) === requestedSiteId)
      ? requestedSiteId
      : null;
    const category = EXPENSE_CATEGORIES.has(
      String(req.query.category || '').toLowerCase()
    )
      ? String(req.query.category).toLowerCase()
      : '';
    const range = resolveAccountingRange({
      range: req.query.range,
      from: req.query.from,
      to: req.query.to
    });
    const page = getPage(req.query.page);

    const result = await listExpenses({
      organizationId: selectedOrg.id,
      siteId,
      category,
      startDate: range.startDate,
      endDate: range.endDate,
      page,
      pageSize: ADMIN_PAGE_SIZE
    });

    const pagination = buildPagination({
      page,
      total: result.total,
      basePath: '/admin/expenses',
      query: {
        org: selectedOrg.id,
        siteId: siteId || '',
        category,
        range: range.range,
        from: range.range === 'custom' ? range.startDate : '',
        to: range.range === 'custom' ? range.endDate : ''
      }
    });

    return renderAdmin(req, res, 'admin/expenses', {
      titleKey: 'expenses.title',
      organizations,
      selectedOrg,
      sites: sites.map((site) => ({
        ...site,
        selected: Number(site.id) === Number(siteId)
      })),
      cashiers,
      categoryOptions: buildExpenseCategoryOptions(req, category),
      paymentMethodOptions: buildExpensePaymentMethodOptions(req),
      expenses: result.expenses.map((row) => ({
        ...row,
        is_active: row.status === 'active',
        category_label: req.t('expenses.category.' + row.category),
        payment_method_label: req.t(
          'expenses.paymentMethod.' + row.payment_method
        )
      })),
      filters: {
        category,
        siteId,
        range: buildAccountingRangeView(range)
      },
      defaultDate: getDarEsSalaamToday(),
      pagination,
      created: String(req.query.created || '') === '1',
      voided: String(req.query.voided || '') === '1'
    });
  } catch (error) {
    console.error('ADMIN EXPENSES ERROR:', error);
    return res.status(500).send('Unable to load expenses.');
  }
});

router.post('/expenses', requireOwnerOrSuperAdmin, async (req, res) => {
  try {
    const { selectedOrg } = await getSelectedOrganization(req);

    if (!selectedOrg) {
      return res.status(400).send('Select a client first.');
    }

    await createExpense({
      organizationId: selectedOrg.id,
      siteId: req.body.siteId,
      category: req.body.category,
      description: req.body.description,
      amountTzs: req.body.amountTzs,
      expenseDate: req.body.expenseDate,
      vendor: req.body.vendor,
      paymentMethod: req.body.paymentMethod,
      reference: req.body.reference,
      cashierUserId: req.body.cashierUserId,
      notes: req.body.notes,
      createdByUserId: req.authUser.id
    });

    return res.redirect(
      '/admin/expenses?org=' +
      encodeURIComponent(selectedOrg.id) +
      '&created=1'
    );
  } catch (error) {
    console.error('ADMIN EXPENSE CREATE ERROR:', error);
    return res.status(400).send(error.message || 'Unable to create expense.');
  }
});

router.post('/expenses/:id/void', requireOwnerOrSuperAdmin, async (req, res) => {
  try {
    const { selectedOrg } = await getSelectedOrganization(req);
    const expenseId = Number(req.params.id);

    if (!selectedOrg || !expenseId) {
      return res.status(400).send('Invalid expense.');
    }

    const expense = await voidExpense({
      organizationId: selectedOrg.id,
      expenseId,
      voidedByUserId: req.authUser.id,
      reason: req.body.reason
    });

    if (!expense) {
      return res.status(404).send('Expense not found or already voided.');
    }

    return res.redirect(
      '/admin/expenses?org=' +
      encodeURIComponent(selectedOrg.id) +
      '&voided=1'
    );
  } catch (error) {
    console.error('ADMIN EXPENSE VOID ERROR:', error);
    return res.status(400).send(error.message || 'Unable to void expense.');
  }
});

router.get('/assets', requireOwnerOrSuperAdmin, async (req, res) => {
  try {
    const { organizations, selectedOrg } = await getSelectedOrganization(req);

    if (!selectedOrg) {
      return renderAdmin(req, res, 'admin/assets', {
        titleKey: 'assets.title',
        organizations,
        selectedOrg: null
      });
    }

    const { sites } = await getAccountingOptions(selectedOrg.id);
    const requestedSiteId = Number(req.query.siteId) || null;
    const siteId = sites.some((site) => Number(site.id) === requestedSiteId)
      ? requestedSiteId
      : null;
    const assetType = ASSET_TYPES.has(
      String(req.query.assetType || '').toLowerCase()
    )
      ? String(req.query.assetType).toLowerCase()
      : '';
    const range = resolveAccountingRange({
      range: req.query.range,
      from: req.query.from,
      to: req.query.to
    });
    const page = getPage(req.query.page);

    const result = await listAssets({
      organizationId: selectedOrg.id,
      siteId,
      assetType,
      startDate: range.startDate,
      endDate: range.endDate,
      page,
      pageSize: ADMIN_PAGE_SIZE
    });

    const pagination = buildPagination({
      page,
      total: result.total,
      basePath: '/admin/assets',
      query: {
        org: selectedOrg.id,
        siteId: siteId || '',
        assetType,
        range: range.range,
        from: range.range === 'custom' ? range.startDate : '',
        to: range.range === 'custom' ? range.endDate : ''
      }
    });

    return renderAdmin(req, res, 'admin/assets', {
      titleKey: 'assets.title',
      organizations,
      selectedOrg,
      sites: sites.map((site) => ({
        ...site,
        selected: Number(site.id) === Number(siteId)
      })),
      assetTypeOptions: buildAssetTypeOptions(req, assetType),
      assets: result.assets.map((row) => ({
        ...row,
        is_active: row.status === 'active',
        asset_type_label: req.t('assets.type.' + row.asset_type)
      })),
      filters: {
        assetType,
        siteId,
        range: buildAccountingRangeView(range)
      },
      defaultDate: getDarEsSalaamToday(),
      pagination,
      created: String(req.query.created || '') === '1',
      disposed: String(req.query.disposed || '') === '1'
    });
  } catch (error) {
    console.error('ADMIN ASSETS ERROR:', error);
    return res.status(500).send('Unable to load assets.');
  }
});

router.post('/assets', requireOwnerOrSuperAdmin, async (req, res) => {
  try {
    const { selectedOrg } = await getSelectedOrganization(req);

    if (!selectedOrg) {
      return res.status(400).send('Select a client first.');
    }

    await createAsset({
      organizationId: selectedOrg.id,
      siteId: req.body.siteId,
      assetType: req.body.assetType,
      name: req.body.name,
      purchasePriceTzs: req.body.purchasePriceTzs,
      purchaseDate: req.body.purchaseDate,
      vendor: req.body.vendor,
      reference: req.body.reference,
      usefulLifeMonths: req.body.usefulLifeMonths,
      notes: req.body.notes,
      createdByUserId: req.authUser.id
    });

    return res.redirect(
      '/admin/assets?org=' +
      encodeURIComponent(selectedOrg.id) +
      '&created=1'
    );
  } catch (error) {
    console.error('ADMIN ASSET CREATE ERROR:', error);
    return res.status(400).send(error.message || 'Unable to create asset.');
  }
});

router.post('/assets/:id/dispose', requireOwnerOrSuperAdmin, async (req, res) => {
  try {
    const { selectedOrg } = await getSelectedOrganization(req);
    const assetId = Number(req.params.id);

    if (!selectedOrg || !assetId) {
      return res.status(400).send('Invalid asset.');
    }

    const asset = await disposeAsset({
      organizationId: selectedOrg.id,
      assetId,
      disposedByUserId: req.authUser.id,
      note: req.body.note
    });

    if (!asset) {
      return res.status(404).send('Asset not found or already disposed.');
    }

    return res.redirect(
      '/admin/assets?org=' +
      encodeURIComponent(selectedOrg.id) +
      '&disposed=1'
    );
  } catch (error) {
    console.error('ADMIN ASSET DISPOSE ERROR:', error);
    return res.status(400).send(error.message || 'Unable to dispose asset.');
  }
});

router.get('/payments', async (req, res) => {
  try {
    const { organizations, selectedOrg } = await getSelectedOrganization(req);

    const allowedStatuses = new Set([
      'paid',
      'pending',
      'failed',
      'cancelled',
      'expired'
    ]);

    const status = allowedStatuses.has(String(req.query.status || '').toLowerCase())
      ? String(req.query.status).toLowerCase()
      : '';
    const siteId = Number(req.query.siteId) || null;
    const search = String(req.query.search || '').trim().slice(0, 100);
    const dateFrom = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.dateFrom || ''))
      ? String(req.query.dateFrom)
      : '';
    const dateTo = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.dateTo || ''))
      ? String(req.query.dateTo)
      : '';
    const page = getPage(req.query.page);

    const sites = selectedOrg
      ? (
          await pool.query(
            `
              SELECT id, name
              FROM sites
              WHERE organization_id = $1
              ORDER BY name
            `,
            [selectedOrg.id]
          )
        ).rows.map((site) => ({
          ...site,
          selected: siteId === Number(site.id)
        }))
      : [];

    let payments = [];
    let total = 0;

    if (selectedOrg) {
      const values = [
        selectedOrg.id,
        status,
        siteId,
        search,
        dateFrom,
        dateTo
      ];

      const where = `
        pt.organization_id = $1
        AND ($2::text = '' OR pt.status = $2)
        AND ($3::bigint IS NULL OR s.id = $3)
        AND (
          $4::text = ''
          OR COALESCE(pt.customer_name, '') ILIKE '%' || $4 || '%'
          OR COALESCE(pt.phone, '') ILIKE '%' || $4 || '%'
          OR COALESCE(pt.reference, '') ILIKE '%' || $4 || '%'
        )
        AND ($5::text = '' OR pt.created_at >= $5::date)
        AND (
          $6::text = ''
          OR pt.created_at < ($6::date + INTERVAL '1 day')
        )
      `;

      const countResult = await pool.query(
        `
          SELECT COUNT(*)::INTEGER AS total
          FROM payment_transactions pt
          JOIN packages p ON p.id = pt.package_id
          JOIN sites s ON s.id = p.site_id
          WHERE ${where}
        `,
        values
      );

      total = countResult.rows[0]?.total || 0;
      const paginationPreview = buildPagination({
        page,
        total,
        basePath: '/admin/payments'
      });
      const offset = (paginationPreview.page - 1) * ADMIN_PAGE_SIZE;

      payments = (
        await pool.query(
          `
            SELECT
              pt.reference,
              pt.customer_name,
              pt.phone,
              pt.amount_tzs,
              pt.gateway_fee_tzs,
              pt.net_amount_tzs,
              pt.status,
              pt.provider,
              pt.created_at,
              pt.paid_at,
              pt.provisioning_status,
              COALESCE(pt.package_name_snapshot, p.name) AS package_name,
              s.id AS site_id,
              COALESCE(pt.site_name_snapshot, s.name) AS site_name
            FROM payment_transactions pt
            JOIN packages p ON p.id = pt.package_id
            JOIN sites s ON s.id = p.site_id
            WHERE ${where}
            ORDER BY pt.created_at DESC
            LIMIT $7 OFFSET $8
          `,
          [...values, ADMIN_PAGE_SIZE, offset]
        )
      ).rows;
    }

    const statusOptions = [
      { value: '', label: req.t('common.allStatuses') },
      { value: 'paid', label: req.t('status.paid') },
      { value: 'pending', label: req.t('status.pending') },
      { value: 'failed', label: req.t('status.failed') },
      { value: 'cancelled', label: req.t('status.cancelled') },
      { value: 'expired', label: req.t('status.expired') }
    ].map((option) => ({
      ...option,
      selected: option.value === status
    }));

    const pagination = buildPagination({
      page,
      total,
      basePath: '/admin/payments',
      query: {
        org: selectedOrg?.id,
        status,
        siteId: siteId || '',
        search,
        dateFrom,
        dateTo
      }
    });

    return renderAdmin(req, res, 'admin/payments', {
      titleKey: 'payments.title',
      organizations,
      selectedOrg,
      sites,
      statusOptions,
      filters: {
        status,
        siteId,
        search,
        dateFrom,
        dateTo
      },
      payments,
      pagination
    });
  } catch (error) {
    console.error('ADMIN PAYMENTS ERROR:', error);
    res.status(500).send('Unable to load payments.');
  }
});

router.post('/customers/:deviceId/complimentary-access', async (req, res) => {
  try {
    const { selectedOrg } = await getSelectedOrganization(req);
    const deviceId = Number(req.params.deviceId);
    const siteId = Number(req.body.siteId);
    const durationSeconds = parseComplimentaryDuration(
      req.body.durationSeconds
    );
    const grantNote = String(req.body.grantNote || '')
      .trim()
      .slice(0, 250) || null;

    if (!selectedOrg || !deviceId || !siteId || !durationSeconds) {
      return res.status(400).send(req.t('customers.invalidFreeAccess'));
    }

    const ownedSite = await pool.query(
      `
        SELECT id
        FROM sites
        WHERE id = $1
          AND organization_id = $2
          AND active = TRUE
        LIMIT 1
      `,
      [siteId, selectedOrg.id]
    );

    if (!ownedSite.rows[0]) {
      return res.status(404).send('Site not found.');
    }

    const deviceResult = await pool.query(
      `
        SELECT d.id, d.mac_address
        FROM devices d
        WHERE d.id = $1
          AND EXISTS (
            SELECT 1
            FROM payment_transactions pt
            WHERE pt.device_id = d.id
              AND pt.organization_id = $2
          )
        LIMIT 1
      `,
      [deviceId, selectedOrg.id]
    );

    const device = deviceResult.rows[0];

    if (!device) {
      return res.status(404).send('Customer device not found.');
    }

    const subscription = await createComplimentarySubscription({
      siteId,
      deviceId: device.id,
      clientMac: device.mac_address,
      durationSeconds,
      grantedByUserId: req.authUser.id,
      grantNote
    });

    console.log('COMPLIMENTARY ACCESS GRANTED:', {
      organizationId: selectedOrg.id,
      siteId,
      deviceId: device.id,
      clientMac: device.mac_address,
      durationSeconds,
      expiresAt: subscription.expires_at,
      grantedByUserId: req.authUser.id
    });

    return res.redirect(
      '/admin/customers?org=' +
      encodeURIComponent(selectedOrg.id) +
      '&freeAccess=granted'
    );
  } catch (error) {
    console.error('ADMIN COMPLIMENTARY ACCESS ERROR:', error);
    return res.status(500).send(req.t('customers.freeAccessFailed'));
  }
});

router.post('/live-clients/complimentary-access', async (req, res) => {
  try {
    const { selectedOrg } = await getSelectedOrganization(req);
    const siteId = Number(req.body.siteId);
    const durationSeconds = parseComplimentaryDuration(
      req.body.durationSeconds
    );
    const clientMac = normalizeMacAddress(
      String(req.body.clientMac || '').replace(/-/g, ':')
    );
    const grantNote = String(req.body.grantNote || '')
      .trim()
      .slice(0, 250) || null;

    if (!selectedOrg || !siteId || !durationSeconds || !clientMac) {
      return res.status(400).send(req.t('customers.invalidFreeAccess'));
    }

    const siteResult = await pool.query(
      `
        SELECT id, external_portal_site_id
        FROM sites
        WHERE id = $1
          AND organization_id = $2
          AND active = TRUE
          AND external_portal_site_id IS NOT NULL
        LIMIT 1
      `,
      [siteId, selectedOrg.id]
    );

    const site = siteResult.rows[0];

    if (!site) {
      return res.status(404).send('Site not found.');
    }

    const device = await getOrCreateDevice(clientMac);

    const subscription = await createComplimentarySubscription({
      siteId,
      deviceId: device.id,
      clientMac,
      durationSeconds,
      grantedByUserId: req.authUser.id,
      grantNote
    });

    console.log('LIVE CLIENT COMPLIMENTARY ACCESS GRANTED:', {
      organizationId: selectedOrg.id,
      siteId,
      deviceId: device.id,
      clientMac,
      durationSeconds,
      expiresAt: subscription.expires_at,
      grantedByUserId: req.authUser.id
    });

    return res.redirect(
      '/admin/live-clients?org=' +
      encodeURIComponent(selectedOrg.id) +
      '&siteId=' +
      encodeURIComponent(siteId) +
      '&freeAccess=granted'
    );
  } catch (error) {
    console.error('ADMIN LIVE CLIENT COMPLIMENTARY ACCESS ERROR:', error);
    return res.status(500).send(req.t('customers.freeAccessFailed'));
  }
});

router.get('/customers', async (req, res) => {
  try {
    const { organizations, selectedOrg } = await getSelectedOrganization(req);
    const search = String(req.query.search || '').trim().slice(0, 100);
    const access = ['active', 'inactive'].includes(String(req.query.access || ''))
      ? String(req.query.access)
      : '';
    const page = getPage(req.query.page);

    let customers = [];
    let total = 0;
    const grantSites = selectedOrg
      ? (
          await pool.query(
            `
              SELECT id, name
              FROM sites
              WHERE organization_id = $1
                AND active = TRUE
              ORDER BY name
            `,
            [selectedOrg.id]
          )
        ).rows
      : [];

    if (selectedOrg) {
      const summarySql = `
        WITH customer_summary AS (
          SELECT
            pt.device_id,
            (
              ARRAY_AGG(
                pt.customer_name
                ORDER BY
                  CASE WHEN pt.status = 'paid' THEN 0 ELSE 1 END,
                  pt.paid_at DESC NULLS LAST,
                  pt.created_at DESC
              ) FILTER (
                WHERE pt.customer_name IS NOT NULL
                  AND BTRIM(pt.customer_name) <> ''
              )
            )[1] AS customer_name,
            (
              ARRAY_AGG(
                pt.phone
                ORDER BY
                  CASE WHEN pt.status = 'paid' THEN 0 ELSE 1 END,
                  pt.paid_at DESC NULLS LAST,
                  pt.created_at DESC
              ) FILTER (
                WHERE pt.phone IS NOT NULL
                  AND BTRIM(pt.phone) <> ''
              )
            )[1] AS phone,
            COUNT(*) FILTER (
              WHERE pt.status = 'paid'
            )::INTEGER AS paid_orders,
            COALESCE(
              SUM(pt.amount_tzs) FILTER (
                WHERE pt.status = 'paid'
              ),
              0
            )::NUMERIC(18,2) AS total_spent,
            MIN(pt.created_at) AS first_seen,
            MAX(pt.created_at) AS last_seen,
            MAX(pt.paid_at) FILTER (
              WHERE pt.status = 'paid'
            ) AS latest_payment_at,
            (
              SELECT COALESCE(
                latest_pt.package_name_snapshot,
                p.name
              )
              FROM payment_transactions latest_pt
              JOIN packages p ON p.id = latest_pt.package_id
              WHERE latest_pt.organization_id = $1
                AND latest_pt.device_id = pt.device_id
                AND latest_pt.status = 'paid'
              ORDER BY
                latest_pt.paid_at DESC NULLS LAST,
                latest_pt.created_at DESC
              LIMIT 1
            ) AS latest_package,
            EXISTS(
              SELECT 1
              FROM subscriptions sub
              JOIN sites sub_site ON sub_site.id = sub.site_id
              WHERE sub.device_id = pt.device_id
                AND sub_site.organization_id = $1
                AND sub.status = 'active'
                AND sub.expires_at > NOW()
            ) AS access_active
          FROM payment_transactions pt
          WHERE pt.organization_id = $1
          GROUP BY pt.device_id
        )
      `;

      const countResult = await pool.query(
        summarySql +
        `
          SELECT COUNT(*)::INTEGER AS total
          FROM customer_summary
          WHERE (
            $2::text = ''
            OR COALESCE(customer_name, '') ILIKE '%' || $2 || '%'
            OR COALESCE(phone, '') ILIKE '%' || $2 || '%'
          )
          AND (
            $3::text = ''
            OR ($3 = 'active' AND access_active = TRUE)
            OR ($3 = 'inactive' AND access_active = FALSE)
          )
        `,
        [selectedOrg.id, search, access]
      );

      total = countResult.rows[0]?.total || 0;
      const paginationPreview = buildPagination({
        page,
        total,
        basePath: '/admin/customers'
      });
      const offset = (paginationPreview.page - 1) * ADMIN_PAGE_SIZE;

      customers = (
        await pool.query(
          summarySql +
          `
            SELECT *
            FROM customer_summary
            WHERE (
              $2::text = ''
              OR COALESCE(customer_name, '') ILIKE '%' || $2 || '%'
              OR COALESCE(phone, '') ILIKE '%' || $2 || '%'
            )
            AND (
              $3::text = ''
              OR ($3 = 'active' AND access_active = TRUE)
              OR ($3 = 'inactive' AND access_active = FALSE)
            )
            ORDER BY last_seen DESC
            LIMIT $4 OFFSET $5
          `,
          [selectedOrg.id, search, access, ADMIN_PAGE_SIZE, offset]
        )
      ).rows;
    }

    const accessOptions = [
      { value: '', label: req.t('common.all') },
      { value: 'active', label: req.t('customers.accessActive') },
      { value: 'inactive', label: req.t('customers.accessExpired') }
    ].map((option) => ({
      ...option,
      selected: option.value === access
    }));

    const pagination = buildPagination({
      page,
      total,
      basePath: '/admin/customers',
      query: {
        org: selectedOrg?.id,
        search,
        access
      }
    });

    return renderAdmin(req, res, 'admin/customers', {
      titleKey: 'customers.title',
      organizations,
      selectedOrg,
      customers,
      grantSites,
      freeAccessGranted:
        String(req.query.freeAccess || '') === 'granted',
      accessOptions,
      filters: {
        search,
        access
      },
      pagination
    });
  } catch (error) {
    console.error('ADMIN CUSTOMERS ERROR:', error);
    res.status(500).send('Unable to load customers.');
  }
});

router.get('/live-clients/data', async (req, res) => {
  try {
    const { selectedOrg } = await getSelectedOrganization(req);
    const page = getPage(req.query.page);
    const requestedSiteId = Number(req.query.siteId);

    if (!selectedOrg || !requestedSiteId) {
      return res.status(400).json({
        success: false,
        error: 'A valid site is required'
      });
    }

    const siteResult = await pool.query(
      `
        SELECT
          id,
          name,
          external_portal_site_id
        FROM sites
        WHERE id = $1
          AND organization_id = $2
          AND active = TRUE
          AND external_portal_site_id IS NOT NULL
        LIMIT 1
      `,
      [requestedSiteId, selectedOrg.id]
    );

    const selectedSite = siteResult.rows[0];

    if (!selectedSite) {
      return res.status(404).json({
        success: false,
        error: 'Site not found'
      });
    }

    const snapshot = await loadLiveClientSnapshot({
      selectedSite,
      page
    });

    const usageView = await loadSavedLiveUsage({ req, selectedOrg, selectedSite, clients: snapshot.clients });

    return res.json({
      success: true,
      clients: usageView.clients,
      usageSummary: usageView.usageSummary,
      total: snapshot.total,
      updatedAt: new Date().toISOString()
    });
  } catch (error) {
    console.error('ADMIN LIVE CLIENTS DATA ERROR:', error);

    return res.status(502).json({
      success: false,
      error: req.t('live.unavailable')
    });
  }
});

router.get('/live-clients', async (req, res) => {
  try {
    const { organizations, selectedOrg } = await getSelectedOrganization(req);
    const page = getPage(req.query.page);

    const linkedSites = selectedOrg
      ? (
          await pool.query(
            `
              SELECT
                id,
                name,
                external_portal_site_id
              FROM sites
              WHERE organization_id = $1
                AND active = TRUE
                AND external_portal_site_id IS NOT NULL
              ORDER BY name
            `,
            [selectedOrg.id]
          )
        ).rows
      : [];

    const requestedSiteId = Number(req.query.siteId);
    const selectedSite =
      linkedSites.find((site) => Number(site.id) === requestedSiteId) ||
      linkedSites[0] ||
      null;

    const siteOptions = linkedSites.map((site) => ({
      ...site,
      selected: selectedSite && Number(site.id) === Number(selectedSite.id)
    }));

    let clients = [];
    let error = null;
    let pagination = buildPagination({
      page: 1,
      total: 0,
      basePath: '/admin/live-clients',
      query: {
        org: selectedOrg?.id,
        siteId: selectedSite?.id
      }
    });

    if (selectedSite) {
      try {
        const snapshot = await loadLiveClientSnapshot({
          selectedSite,
          page
        });

        clients = snapshot.clients;

        const inferredTotal =
          snapshot.total ??
          (
            (page - 1) * ADMIN_PAGE_SIZE +
            clients.length +
            (clients.length === ADMIN_PAGE_SIZE ? 1 : 0)
          );

        pagination = buildPagination({
          page,
          total: inferredTotal,
          basePath: '/admin/live-clients',
          query: {
            org: selectedOrg.id,
            siteId: selectedSite.id
          }
        });
      } catch (omadaError) {
        console.error('ADMIN LIVE CLIENTS OMADA ERROR:', omadaError);
        error = req.t('live.unavailable');
      }
    }

    const usageView = selectedSite
      ? await loadSavedLiveUsage({ req, selectedOrg, selectedSite, clients }) : null;

    return renderAdmin(req, res, 'admin/live-clients', {
      titleKey: 'live.title',
      organizations,
      selectedOrg,
      selectedSite,
      siteOptions,
      clients: usageView?.clients || clients,
      usageSummary: usageView?.usageSummary,
      pagination,
      freeAccessGranted:
        String(req.query.freeAccess || '') === 'granted',
      error
    });
  } catch (error) {
    console.error('ADMIN LIVE CLIENTS ERROR:', error);
    res.status(500).send('Unable to load live clients.');
  }
});

const loadWalletPageData = async ({
  selectedOrg,
  payoutPage = 1
}) => {
  if (!selectedOrg) {
    return {
      wallet: {
        available_balance: 0,
        ledger_balance: 0,
        reserved_balance: 0,
        gateway_fees: 0,
        platform_fees: 0,
        payout_fees: 0,
        paid_out: 0,
        entries: 0
      },
      settlement: {
        gross_collected: 0,
        net_collected: 0,
        unreconciled_payments: 0
      },
      payouts: [],
      payoutPagination: buildPagination({
        page: 1,
        total: 0,
        basePath: '/admin/wallet',
        pageParam: 'payoutPage'
      })
    };
  }

  const [
    walletResult,
    reserveResult,
    settlementResult,
    payoutCountResult
  ] = await Promise.all([
    pool.query(
      `
        SELECT
          COALESCE(
            SUM(
              CASE
                WHEN entry_type = 'adjustment' AND amount_tzs > 0 THEN 0
                ELSE amount_tzs
              END
            ),
            0
          )::NUMERIC(18,2) AS ledger_balance,
          COALESCE(
            -SUM(amount_tzs) FILTER (WHERE entry_type = 'gateway_fee'),
            0
          )::NUMERIC(18,2) AS gateway_fees,
          COALESCE(
            -SUM(amount_tzs) FILTER (WHERE entry_type = 'platform_fee'),
            0
          )::NUMERIC(18,2) AS platform_fees,
          COALESCE(
            -SUM(amount_tzs) FILTER (WHERE entry_type = 'payout_debit'),
            0
          )::NUMERIC(18,2) AS paid_out,
          COALESCE(
            -SUM(amount_tzs) FILTER (WHERE entry_type = 'payout_fee'),
            0
          )::NUMERIC(18,2) AS payout_fees,
          COUNT(*)::INTEGER AS entries
        FROM wallet_entries
        WHERE organization_id = $1
      `,
      [selectedOrg.id]
    ),
    pool.query(
      `
        SELECT
          COALESCE(SUM(total_amount_tzs), 0)::NUMERIC(18,2) AS reserved_balance
        FROM payout_transactions
        WHERE organization_id = $1
          AND status IN ('pending', 'processing')
      `,
      [selectedOrg.id]
    ),
    pool.query(
      `
        SELECT
          COALESCE(
            SUM(amount_tzs) FILTER (WHERE status = 'paid'),
            0
          )::NUMERIC(18,2) AS gross_collected,
          COALESCE(
            SUM(net_amount_tzs) FILTER (
              WHERE status = 'paid'
                AND net_amount_tzs IS NOT NULL
            ),
            0
          )::NUMERIC(18,2) AS net_collected,
          COUNT(*) FILTER (
            WHERE status = 'paid'
              AND (
                gateway_fee_tzs IS NULL
                OR net_amount_tzs IS NULL
              )
          )::INTEGER AS unreconciled_payments
        FROM payment_transactions
        WHERE organization_id = $1
      `,
      [selectedOrg.id]
    ),
    pool.query(
      `
        SELECT COUNT(*)::INTEGER AS total
        FROM payout_transactions
        WHERE organization_id = $1
      `,
      [selectedOrg.id]
    )
  ]);

  const ledgerBalance = Number(
    walletResult.rows[0]?.ledger_balance || 0
  );
  const reservedBalance = Number(
    reserveResult.rows[0]?.reserved_balance || 0
  );
  const payoutTotal = Number(
    payoutCountResult.rows[0]?.total || 0
  );

  const payoutPagination = buildPagination({
    page: payoutPage,
    total: payoutTotal,
    basePath: '/admin/wallet',
    pageParam: 'payoutPage',
    query: {
      org: selectedOrg.id
    }
  });

  const payoutOffset =
    (payoutPagination.page - 1) * ADMIN_PAGE_SIZE;

  const payoutResult = await pool.query(
    `
      SELECT
        id,
        reference,
        provider_reference,
        recipient_phone,
        recipient_name,
        network,
        amount_tzs,
        fee_tzs,
        total_amount_tzs,
        status,
        created_at,
        paid_at,
        failed_at,
        cancelled_at
      FROM payout_transactions
      WHERE organization_id = $1
      ORDER BY created_at DESC
      LIMIT $2 OFFSET $3
    `,
    [selectedOrg.id, ADMIN_PAGE_SIZE, payoutOffset]
  );

  return {
    wallet: {
      ...walletResult.rows[0],
      ledger_balance: ledgerBalance,
      reserved_balance: reservedBalance,
      available_balance: ledgerBalance - reservedBalance
    },
    settlement: settlementResult.rows[0],
    payouts: payoutResult.rows,
    payoutPagination
  };
};

const buildPayoutNetworkOptions = (selectedNetwork = 'MPESA') =>
  mobileMoneyNetworks.map((network) => ({
    ...network,
    selected: network.value === selectedNetwork
  }));

const renderWalletPage = async (req, res, {
  organizations,
  selectedOrg,
  withdrawalPreview = null,
  withdrawalForm = null,
  withdrawalRequestKey = null,
  withdrawalError = null,
  withdrawalSuccess = false
}) => {
  const pageData = await loadWalletPageData({
    selectedOrg,
    payoutPage: getPage(req.query.payoutPage)
  });

  return renderAdmin(req, res, 'admin/wallet', {
    titleKey: 'wallet.title',
    organizations,
    selectedOrg,
    ...pageData,
    withdrawalPreview,
    withdrawalForm,
    withdrawalRequestKey,
    withdrawalError,
    withdrawalSuccess,
    payoutNetworks: buildPayoutNetworkOptions(
      withdrawalPreview?.network ||
      withdrawalForm?.network ||
      'MPESA'
    )
  });
};

router.get('/wallet', async (req, res) => {
  try {
    const { organizations, selectedOrg } =
      await getSelectedOrganization(req);

    return renderWalletPage(req, res, {
      organizations,
      selectedOrg,
      withdrawalSuccess:
        String(req.query.withdrawal || '') === 'requested'
    });
  } catch (error) {
    console.error('ADMIN WALLET ERROR:', error);
    res.status(500).send('Unable to load wallet.');
  }
});

router.post('/wallet/withdraw/verify', async (req, res) => {
  try {
    const { organizations, selectedOrg } =
      await getSelectedOrganization(req);

    if (!selectedOrg) {
      return res.status(400).send('Select a client first.');
    }

    const withdrawalForm = {
      phone: String(req.body.phone || '').trim(),
      network: String(req.body.network || 'MPESA').trim(),
      amountTzs: String(req.body.amountTzs || '').trim()
    };

    try {
      const preview = await previewMobileMoneyPayout({
        phone: withdrawalForm.phone,
        network: withdrawalForm.network,
        amountTzs: withdrawalForm.amountTzs
      });

      const pageData = await loadWalletPageData({
        selectedOrg,
        payoutPage: 1
      });

      if (
        Number(pageData.wallet.available_balance) <
        Number(preview.totalAmountTzs)
      ) {
        return renderAdmin(req, res, 'admin/wallet', {
          titleKey: 'wallet.title',
          organizations,
          selectedOrg,
          ...pageData,
          withdrawalForm,
          withdrawalPreview: null,
          withdrawalError: req.t('wallet.insufficient'),
          withdrawalSuccess: false,
          payoutNetworks: buildPayoutNetworkOptions(
            withdrawalForm.network
          )
        });
      }

      return renderAdmin(req, res, 'admin/wallet', {
        titleKey: 'wallet.title',
        organizations,
        selectedOrg,
        ...pageData,
        withdrawalForm,
        withdrawalPreview: preview,
        withdrawalRequestKey: crypto.randomBytes(12).toString('hex'),
        withdrawalError: null,
        withdrawalSuccess: false,
        payoutNetworks: buildPayoutNetworkOptions(
          preview.network
        )
      });
    } catch (error) {
      console.error('ADMIN PAYOUT VERIFY ERROR:', error);

      return renderWalletPage(req, res, {
        organizations,
        selectedOrg,
        withdrawalForm,
        withdrawalError: error.message
      });
    }
  } catch (error) {
    console.error('ADMIN PAYOUT VERIFY PAGE ERROR:', error);
    res.status(500).send('Unable to verify withdrawal.');
  }
});

router.post('/wallet/withdraw/confirm', async (req, res) => {
  try {
    const { organizations, selectedOrg } =
      await getSelectedOrganization(req);

    if (!selectedOrg) {
      return res.status(400).send('Select a client first.');
    }

    const phone = String(req.body.phone || '').trim();
    const network = String(req.body.network || 'MPESA').trim();
    const amountTzs = String(req.body.amountTzs || '').trim();
    const requestKey = String(req.body.requestKey || '')
      .trim()
      .toLowerCase();

    if (!/^[a-f0-9]{24}$/.test(requestKey)) {
      return renderWalletPage(req, res, {
        organizations,
        selectedOrg,
        withdrawalForm: {
          phone,
          network,
          amountTzs
        },
        withdrawalError: req.t('wallet.previewExpired')
      });
    }

    const reference =
      'WDL-' +
      selectedOrg.id +
      '-' +
      requestKey.toUpperCase();

    try {
      await requestMobileMoneyPayout({
        organizationId: selectedOrg.id,
        requestedByUserId: req.authUser?.id,
        reference,
        phone,
        network,
        amountTzs,
        remarks: 'Solidus WiFi wallet withdrawal'
      });

      return res.redirect(
        '/admin/wallet?org=' +
        encodeURIComponent(selectedOrg.id) +
        '&withdrawal=requested'
      );
    } catch (error) {
      console.error('ADMIN PAYOUT REQUEST ERROR:', error);

      const withdrawalError =
        error.code === 'INSUFFICIENT_WALLET_BALANCE'
          ? req.t('wallet.insufficient')
          : req.t('wallet.withdrawalFailed') + ' ' + error.message;

      return renderWalletPage(req, res, {
        organizations,
        selectedOrg,
        withdrawalForm: {
          phone,
          network,
          amountTzs
        },
        withdrawalError
      });
    }
  } catch (error) {
    console.error('ADMIN PAYOUT CONFIRM PAGE ERROR:', error);
    res.status(500).send('Unable to submit withdrawal.');
  }
});

module.exports = router;
