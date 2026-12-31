with wallet_summary as(
    select 
    user_id,
    count(*) as wallet_count,
    count(*) filter (where balance > 0) as funded_wallet_count,
    coalesce(sum(balance) filter (where asset = 'USDT'), 0::numeric) as usdt_balance
    FROM wallet_accounts
  GROUP BY user_id
),
watchlist_summary AS (
  SELECT user_id, COUNT(*) AS watchlist_count
  FROM watchlist_items
  GROUP BY user_id
),
transaction_summary as(
    select 
    wa.user_id,
    COUNT(wt.id) AS transaction_count,
    COALESCE(SUM(wt.amount) FILTER (WHERE wt.kind = 'CREDIT'), 0::numeric) AS total_credits,
    COALESCE(SUM(wt.amount) FILTER (WHERE wt.kind = 'DEBIT'), 0::numeric) AS total_debits,
    MAX(wt.created_at) AS last_transaction_at
  FROM wallet_accounts wa
  LEFT JOIN wallet_transactions wt
    ON wt.wallet_account_id = wa.id
  GROUP BY wa.user_id
),
order_summary as(
    select 
    user_id,
    count(*) as order_count,
    count(*) filter (where status ='FILLED') as filled_order_count,
    coalesce(sum(cummulative_quote_qty), 0::numeric) as traded_quote_total,
    MAX(created_at) AS last_order_at
   FROM orders
GROUP BY user_id
)
select 
u.id,
u.username,
coalesce(ws.wallet_count,0) as wallet_count,
  COALESCE(ws.usdt_balance, 0::numeric) AS usdt_balance,
 COALESCE(ts.transaction_count, 0) AS transaction_count,
  COALESCE(ts.total_credits, 0::numeric) AS total_credits,
  COALESCE(ts.total_debits, 0::numeric) AS total_debits,
  ts.last_transaction_at,
  COALESCE(os.order_count, 0) AS order_count,
  COALESCE(os.filled_order_count, 0) AS filled_order_count,
  COALESCE(os.traded_quote_total, 0::numeric) AS traded_quote_total,
  os.last_order_at,
  COALESCE(wls.watchlist_count, 0) AS watchlist_count
  FROM users u
LEFT JOIN wallet_summary ws ON ws.user_id = u.id
LEFT JOIN transaction_summary ts ON ts.user_id = u.id
LEFT JOIN order_summary os ON os.user_id = u.id
LEFT JOIN watchlist_summary wls ON wls.user_id = u.id
ORDER BY
  COALESCE(ws.usdt_balance, 0::numeric) DESC,
  COALESCE(os.order_count, 0) DESC,
  u.username
LIMIT 50;