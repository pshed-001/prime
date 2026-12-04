import { ASSET_CATEGORIES, SUPPORTED_CURRENCIES } from '@prime/shared'

// Expenditure categories are the record dict from the design doc (4.2).
// Budget-affected categories are: income, food_and_drinks, entertainment,
// transport, shopping, housing, other.
export const CATEGORY_DICT = {
  INCOME: { label: 'Income', emoji: '💰', budget: true },
  FOOD_AND_DRINKS: { label: 'Food & Drinks', emoji: '🍔', budget: true },
  ENTERTAINMENT: { label: 'Entertainment', emoji: '🎬', budget: true },
  TRANSPORT: { label: 'Transport', emoji: '🚗', budget: true },
  SHOPPING: { label: 'Shopping', emoji: '🛍️', budget: true },
  HOUSING: { label: 'Housing', emoji: '🏠', budget: true },
  OTHER: { label: 'Other', emoji: '📦', budget: true }
}

// Keys must stay in sync with the server's AssetCategory enum - an unknown
// category is rejected by POST /api/sync with 422 VALIDATION_FAILED.
const ASSET_LABELS = {
  DEVICE: { label: 'Device', emoji: '📱' },
  VEHICLE: { label: 'Vehicle', emoji: '🚙' },
  PROPERTY: { label: 'Property', emoji: '🏘️' },
  BANK_ACCOUNT: { label: 'Bank Account', emoji: '🏦' },
  INVESTMENT: { label: 'Investment', emoji: '📈' },
  OTHER: { label: 'Other', emoji: '📦' }
}

export const ASSET_CATEGORY_DICT = Object.fromEntries(
  ASSET_CATEGORIES.map((category) => [
    category,
    ASSET_LABELS[category] ?? { label: category, emoji: '📦' }
  ])
)

// Same list the API validates against (AED included, so no offline record is
// created with a currency the server will refuse).
export const currencyList = SUPPORTED_CURRENCIES