begin;
drop function if exists public.record_customer_subscription_invoice(text,text,text,integer,integer,integer,integer);
create or replace function public.record_customer_subscription_invoice(p_invoice_id text,p_stripe_subscription_id text,p_payment_intent_id text,p_amount integer,p_tax_cents integer default 0,p_delivery_cents integer default 0,p_tax_rate_bps integer default 0,p_credited_cycle boolean default false)
returns void language plpgsql security invoker set search_path=public as $$
declare s subscriptions%rowtype; w weekly_menus%rowtype; choices jsonb; created_order uuid; c customers%rowtype; previous orders%rowtype;
begin
 -- The service webhook validates fully credited cycles before passing zero.
 if p_amount is null or p_amount<0 then raise exception 'Invalid renewal amount.'; end if;
 if p_amount=0 and p_credited_cycle is not true then return; end if;
 if p_tax_cents<0 or p_delivery_cents<0 or p_amount<p_tax_cents+p_delivery_cents or p_tax_rate_bps not in (0,825) then raise exception 'Invalid invoice totals.'; end if;
 perform pg_advisory_xact_lock(hashtextextended(p_invoice_id,0));
 if exists(select 1 from orders where stripe_invoice_id=p_invoice_id) then return; end if;
 select * into s from subscriptions where stripe_subscription_id=p_stripe_subscription_id for update;
 if not found then raise exception 'Subscription not yet synchronized; retry invoice.'; end if;
 select * into c from customers where id=s.customer_id;
 select * into previous from orders where subscription_id=s.id order by created_at desc limit 1;
 select * into w from weekly_menus where is_published and week_start>=(now() at time zone 'America/New_York')::date order by week_start desc limit 1;
 select items into choices from subscription_week_choices where subscription_id=s.id and menu_id=w.id;
 if choices is not null and (select sum(quantity) from jsonb_to_recordset(choices) as i(quantity integer))<>coalesce(s.included_credits_snapshot,s.plan_size) then choices:=null; end if;
 if choices is not null and exists(select 1 from jsonb_to_recordset(choices) as i(meal_id uuid,meal_size_id uuid,quantity integer) left join meals m on m.id=i.meal_id left join meal_sizes z on z.id=i.meal_size_id and z.meal_id=m.id where m.id is null or z.id is null or not m.is_active or not m.is_available_for_subscription or not z.is_active or not z.is_available_for_subscription or z.servings is null or z.servings<=0 or not exists(select 1 from weekly_menu_items mi where mi.menu_id=w.id and mi.meal_id=m.id and not mi.sold_out)) then choices:=null; end if;
 if choices is not null and not subscription_mix_valid(choices,coalesce(s.included_credits_snapshot,s.plan_size)) then choices:=null; end if;
 insert into orders(tax_cents,tax_rate_bps,delivery_fee_cents,customer_id,subscription_id,order_type,status,payment_status,fulfillment_status,paid_at,week_start,subtotal_cents,total_cents,containers_issued,stripe_invoice_id,stripe_payment_intent_id,needs_meal_selection,delivery_address_line1,delivery_address_line2,delivery_city,delivery_zip,delivery_notes,included_credits_snapshot)
 values(p_tax_cents,p_tax_rate_bps,p_delivery_cents,s.customer_id,s.id,'subscription','paid','paid','unfulfilled',now(),w.week_start,p_amount-p_tax_cents-p_delivery_cents,p_amount,coalesce(s.included_credits_snapshot,s.plan_size),p_invoice_id,p_payment_intent_id,choices is null,c.address_line1,c.address_line2,c.city,c.zip,c.delivery_notes,coalesce(s.included_credits_snapshot,s.plan_size)) returning id into created_order;
 if choices is not null then
  insert into order_items(order_id,meal_id,meal_size_id,meal_name_snapshot,size_label_snapshot,servings_snapshot,quantity,unit_price_cents)
   select created_order,m.id,z.id,m.name,z.label,z.servings,i.quantity,0 from jsonb_to_recordset(choices) as i(meal_id uuid,meal_size_id uuid,quantity integer) join meals m on m.id=i.meal_id join meal_sizes z on z.id=i.meal_size_id and z.meal_id=m.id;
 end if;
end $$;
revoke all on function public.record_customer_subscription_invoice(text,text,text,integer,integer,integer,integer,boolean) from public,anon,authenticated;
grant execute on function public.record_customer_subscription_invoice(text,text,text,integer,integer,integer,integer,boolean) to service_role;
commit;
