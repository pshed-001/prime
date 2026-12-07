import { useEffect, useMemo, useState } from 'react'
import { Pressable, Text, TextInput, View } from 'react-native'
import { Sheet, createFieldStyles } from './Sheet.jsx'
import { DatePickerField } from './DatePickerField.jsx'
import { EstimatedBadge } from './EstimatedBadge.jsx'
import { useExpensesStore } from '../store/expenses.js'
import { useSettingsStore } from '../store/settings.js'
import { getRate } from '../lib/exchange-rates.js'
import { CATEGORY_DICT, currencyList } from '../constants/categories.js'
import { formatMoney, todayInTimezone, toLocalDateTime } from '../utils/format.js'
import { useTheme } from '../constants/theme.js'

const CATEGORIES = Object.keys(CATEGORY_DICT)

export function AddExpenseBottomSheet({ visible, onClose }) {
  const add = useExpensesStore((s) => s.add)
  const base = useSettingsStore((s) => s.baseCurrency)
  const timezone = useSettingsStore((s) => s.timezone)
  const theme = useTheme()
  const f = useMemo(() => createFieldStyles(theme), [theme])

  const [type, setType] = useState('EXPENSE')
  const [amount, setAmount] = useState('')
  const [currency, setCurrency] = useState(base)
  const [category, setCategory] = useState('FOOD_AND_DRINKS')
  const [note, setNote] = useState('')
  const [date, setDate] = useState(todayInTimezone(timezone))
  const [rate, setRate] = useState(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    if (!visible) return
    if (currency === base) {
      setRate({ rate: 1, estimated: false, from: currency, to: base })
      return () => {
        active = false
      }
    }
    // Do not let the form submit with the last currency's rate (or the stale
    // 1.0 placeholder) while the real rate is still loading.
    setRate(null)
    getRate({ from: currency, to: base }).then((r) => {
      if (active) setRate({ ...r, from: currency, to: base })
    })
    return () => {
      active = false
    }
  }, [currency, base, visible])

  // Guard against a tap landing before the effect has cleared the previous
  // currency's rate: only trust a rate fetched for the current pair.
  const readyRate = rate && rate.from === currency && rate.to === base ? rate : null
  const numeric = Number(amount.replace(/,/g, ''))
  const converted = Number.isFinite(numeric) && readyRate ? numeric * readyRate.rate : null

  async function submit() {
    if (!numeric || numeric <= 0) {
      setError('Enter a valid amount.')
      return
    }
    if (currency !== base && !readyRate) {
      setError('Fetching the exchange rate. Try again in a moment.')
      return
    }
    await add({
      amount: numeric,
      currency,
      amountBase: converted ?? numeric,
      exchangeRate: readyRate?.estimated ? readyRate.rate : null,
      rateIsEst: readyRate?.estimated === true,
      type,
      category: type === 'INCOME' ? 'INCOME' : category,
      note,
      date: toLocalDateTime(date, new Date().toTimeString().slice(0, 8))
    })
    setAmount('')
    setNote('')
    setRate(null)
    setError('')
    onClose()
  }

  return (
    <Sheet visible={visible} onClose={onClose} title="Add Expense">
      <View style={f.row}>
        {['EXPENSE', 'INCOME'].map((t) => (
          <Pressable key={t} onPress={() => setType(t)} style={[f.chip, type === t && f.chipActive]}>
            <Text style={[f.chipText, type === t && f.chipTextActive]}>{t}</Text>
          </Pressable>
        ))}
      </View>

      <Text style={f.label}>Amount</Text>
      <TextInput
        style={f.input}
        value={amount}
        onChangeText={setAmount}
        keyboardType="decimal-pad"
        placeholder="0.00"
        placeholderTextColor={'#9ca3af'}
      />
      {currency !== base ? (
        <Text style={{ fontSize: 12, marginTop: 4, color: theme.textSecondary }}>
          {readyRate ? (
            <>
              ≈ {formatMoney(converted, base)} <EstimatedBadge visible={readyRate.estimated} />
            </>
          ) : (
            'Fetching exchange rate…'
          )}
        </Text>
      ) : null}

      <Text style={f.label}>Currency</Text>
      <View style={f.row}>
        {currencyList.map((c) => (
          <Pressable
            key={c}
            onPress={() => setCurrency(c)}
            style={[f.chip, currency === c && f.chipActive]}
          >
            <Text style={[f.chipText, currency === c && f.chipTextActive]}>{c}</Text>
          </Pressable>
        ))}
      </View>

      {type === 'EXPENSE' ? (
        <>
          <Text style={f.label}>Category</Text>
          <View style={f.row}>
            {CATEGORIES.filter((c) => c !== 'INCOME').map((c) => (
              <Pressable
                key={c}
                onPress={() => setCategory(c)}
                style={[f.chip, category === c && f.chipActive]}
              >
                <Text style={[f.chipText, category === c && f.chipTextActive]}>
                  {CATEGORY_DICT[c].label}
                </Text>
              </Pressable>
            ))}
          </View>
        </>
      ) : null}

      <DatePickerField label="Date" value={date} onChange={setDate} />

      <Text style={f.label}>Note (optional)</Text>
      <TextInput style={f.input} value={note} onChangeText={setNote} />

      {error ? <Text style={f.error}>{error}</Text> : null}
      <Pressable style={f.submit} onPress={submit}>
        <Text style={f.submitText}>Save</Text>
      </Pressable>
    </Sheet>
  )
}