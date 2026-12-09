require('dotenv').config();

const app = require('./app');
const { startPaymentReconciliationWorker } = require('./services/payments/payment-reconciliation-worker');
const { startUsageWorker } = require('./services/usage/usage-worker');
const {
  startOmadaOnboardingWorker
} = require('./services/omada/onboarding-worker');

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  startOmadaOnboardingWorker();
  startUsageWorker();
  startPaymentReconciliationWorker();
});
