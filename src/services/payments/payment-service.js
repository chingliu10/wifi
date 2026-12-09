const mockProvider = require('./providers/mock-provider');
const splashpayProvider = require('./providers/splashpay-provider');

const getProvider = () => {
  const provider = (process.env.PAYMENT_PROVIDER || 'mock').toLowerCase();

  if (provider === 'mock') {
    return mockProvider;
  }

  if (provider === 'splashpay') {
    return splashpayProvider;
  }

  throw new Error(`Unsupported payment provider: ${provider}`);
};

const checkPaymentStatus = async ({ reference, signal }) => {
  const provider = getProvider();

  if (typeof provider.checkPaymentStatus !== 'function') {
    throw new Error('Active payment provider does not support status checks');
  }

  return provider.checkPaymentStatus({ reference, signal });
};

const initiatePayment = async ({
  transaction,
  packageData
}) => {
  const provider = getProvider();

  return provider.initiatePayment({
    reference: transaction.reference,
    customerName: transaction.customer_name,
    phone: transaction.phone,
    amountTzs: transaction.amount_tzs,
    packageData,
    clientMac: transaction.client_mac
  });
};

module.exports = {
  initiatePayment,
  checkPaymentStatus
};
