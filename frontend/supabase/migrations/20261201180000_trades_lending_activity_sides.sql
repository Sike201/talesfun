-- Allow full lending Activity: repay / close_borrow / liquidate.
alter table public.trades drop constraint if exists trades_side_check;

alter table public.trades
  add constraint trades_side_check
  check (side in (
    'buy',
    'sell',
    'long',
    'short',
    'borrow',
    'close_long',
    'close_short',
    'close_borrow',
    'repay',
    'liquidate'
  ));
