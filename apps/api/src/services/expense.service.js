import { v7 as uuidv7 } from 'uuid'
import { Prisma } from '@prisma/client'
import { prisma } from '../lib/prisma.js'
import { withRls } from '../lib/rls.js'
import { convert } from '../lib/exchange-rate.js'
import { serializeRecord } from '../lib/serialize.js'
import { dayRangeInTimezone } from '../lib/time.js'
import { AppError, ErrorCodes, ErrorMessage } from '../lib/errors.js'

function notFound() {
  return new AppError(ErrorCodes.NOT_FOUND, ErrorMessage[ErrorCodes.NOT_FOUND], { status: 404 })
}

async function getBaseCurrency(userId) {
  const settings = await prisma.userSettings.findUnique({ where: { userId } })
  return settings?.baseCurrency ?? 'NGN'
}

export async function createExpense({ userId, data }) {
  const baseCurrency = await getBaseCurrency(userId)
  const body = { ...data }
  const amount = new Prisma.Decimal(body.amount)

  if (body.currency === baseCurrency) {
    body.amountBase = amount
    body.exchangeRate = new Prisma.Decimal(1)
    body.rateIsEstimate = false
  } else {
    const conv = await convert({
      userId,
      amount,
      fromCurrency: body.currency,
      baseCurrency
    })
    body.amountBase = conv.amountBase
    body.exchangeRate = conv.exchangeRate
    body.rateIsEstimate = conv.rateIsEstimate
  }

  const expense = await prisma.expense.create({
    // Authenticated identity wins over echoed client fields (H2).
    data: { ...body, id: body.id ?? uuidv7(), userId }
  })
  return serializeRecord(expense)
}

export async function listExpenses({
  userId,
  page = 1,
  limit = 20,
  from,
  to,
  type,
  includeDeleted = false
}) {
  const where = { userId }
  if (!includeDeleted) where.deletedAt = null
  if (type) where.type = type
  if (from || to) {
    where.date = {}
    if (from) where.date.gte = new Date(from)
    if (to) where.date.lte = new Date(to)
  }

  const { total, rows } = await withRls(async (tx) => {
    const total = await tx.expense.count({ where })
    const rows = await tx.expense.findMany({
      where,
      orderBy: { date: 'desc' },
      skip: (page - 1) * limit,
      take: limit
    })
    return { total, rows }
  })
  return { total, page, limit, data: serializeRecord(rows) }
}

export async function getExpense({ userId, id }) {
  const expense = await prisma.expense.findFirst({ where: { id, userId } })
  if (!expense) throw notFound()
  return serializeRecord(expense)
}

export async function updateExpense({ userId, id, data }) {
  const existing = await prisma.expense.findFirst({ where: { id, userId } })
  if (!existing) throw notFound()
  if (existing.deletedAt) {
    throw new AppError(ErrorCodes.GONE, ErrorMessage[ErrorCodes.GONE], { status: 410 })
  }

  const baseCurrency = await getBaseCurrency(userId)
  const next = { ...data }
  // M8: a currency-less update still uses the stored currency, and changing
  // the amount (even in the same currency) always recomputes amountBase/rate.
  const currency = next.currency ?? existing.currency
  const amountChanged = next.amount !== undefined
  const currencyChanged = next.currency !== undefined && next.currency !== existing.currency

  if (amountChanged || currencyChanged || currency !== baseCurrency) {
    const amount = new Prisma.Decimal(next.amount ?? existing.amount)
    if (currency === baseCurrency) {
      next.amountBase = amount
      next.exchangeRate = new Prisma.Decimal(1)
      next.rateIsEstimate = false
    } else {
      const conv = await convert({ userId, amount, fromCurrency: currency, baseCurrency })
      next.amountBase = conv.amountBase
      next.exchangeRate = conv.exchangeRate
      next.rateIsEstimate = conv.rateIsEstimate
    }
  }

  const changedFields = Object.fromEntries(
    Object.entries(next).filter(([k]) => k !== 'version')
  )
  const previousValues = Object.fromEntries(
    Object.keys(changedFields).map((k) => [k, existing[k]])
  )

  // DB-08: financial mutation + AuditLog in the same transaction.
  const expense = await withRls(async (tx) => {
    const updated = await tx.expense.update({
      where: { id },
      data: { ...next, userId, version: { increment: 1 } }
    })
    await tx.auditLog.create({
      data: {
        id: uuidv7(),
        userId,
        tableName: 'expenses',
        recordId: id,
        operation: 'UPDATE',
        changedFields: serializeRecord(changedFields),
        previousValues: serializeRecord(previousValues)
      }
    })
    return updated
  })
  return serializeRecord(expense)
}

export async function deleteExpense({ userId, id }) {
  const existing = await prisma.expense.findFirst({ where: { id, userId } })
  if (!existing) throw notFound()
  if (existing.deletedAt) {
    throw new AppError(ErrorCodes.GONE, ErrorMessage[ErrorCodes.GONE], { status: 410 })
  }

  // DB-07 + DB-08: soft delete + tombstone + audit log in one transaction.
  await withRls(async (tx) => {
    await tx.expense.update({ where: { id }, data: { deletedAt: new Date() } })
    await tx.tombstone.create({ data: { id: uuidv7(), userId, tableName: 'expenses', recordId: id } })
    await tx.auditLog.create({
      data: {
        id: uuidv7(),
        userId,
        tableName: 'expenses',
        recordId: id,
        operation: 'DELETE',
        changedFields: { deletedAt: new Date().toISOString() },
        previousValues: { deletedAt: null }
      }
    })
  })
  return { message: 'Expense deleted.' }
}

export async function summaryByRange({ userId, from, to, timezone = 'UTC' }) {
  const settings = await prisma.userSettings.findUnique({ where: { userId } })
  const base = settings?.baseCurrency ?? 'NGN'
  const tz = settings?.timezone ?? timezone

  let start, end
  if (from && to) {
    start = new Date(from)
    end = new Date(to)
  } else {
    // M9: real local midnight -> UTC instant, not T00:00:00Z.
    const range = dayRangeInTimezone(new Date(), tz)
    start = range.start
    end = range.end
  }

  const rows = await prisma.expense.findMany({
    where: { userId, deletedAt: null, date: { gte: start, lt: end } },
    select: { type: true, amountBase: true }
  })

  // M7: stay Decimal through the whole aggregation; serialization converts.
  let totalIncome = new Prisma.Decimal(0)
  let totalExpense = new Prisma.Decimal(0)
  for (const row of rows) {
    if (row.type === 'INCOME') totalIncome = totalIncome.plus(row.amountBase)
    else totalExpense = totalExpense.plus(row.amountBase)
  }
  const netBalance = totalIncome.minus(totalExpense)
  const dailyBudget = settings?.dailyBudget ? new Prisma.Decimal(settings.dailyBudget) : null
  const budgetUsedPercent =
    dailyBudget && totalExpense.gt(0)
      ? Math.min(1000, Math.round(totalExpense.div(dailyBudget).times(100).toNumber()))
      : 0

  return serializeRecord({
    date: start.toISOString().slice(0, 10),
    baseCurrency: base,
    totalIncome,
    totalExpense,
    netBalance,
    dailyBudget,
    budgetUsedPercent,
    transactionCount: rows.length,
    from: start.toISOString(),
    to: end.toISOString()
  })
}

// Recomputes amountBase/exchangeRate of every non-deleted expense so history
// reflects the newly selected base currency (design doc 19.3).
export async function recomputeBaseCurrency(userId, newBaseCurrency) {
  const rows = await prisma.expense.findMany({
    where: { userId, deletedAt: null },
    select: { id: true, amount: true, currency: true }
  })
  for (const row of rows) {
    const amount = new Prisma.Decimal(row.amount)
    if (row.currency === newBaseCurrency) {
      await prisma.expense.update({
        where: { id: row.id },
        data: { amountBase: amount, exchangeRate: new Prisma.Decimal(1), rateIsEstimate: false }
      })
    } else {
      const conv = await convert({
        userId,
        amount,
        fromCurrency: row.currency,
        baseCurrency: newBaseCurrency
      })
      await prisma.expense.update({
        where: { id: row.id },
        data: { amountBase: conv.amountBase, exchangeRate: conv.exchangeRate, rateIsEstimate: conv.rateIsEstimate }
      })
    }
  }
  return { recomputed: rows.length }
}
