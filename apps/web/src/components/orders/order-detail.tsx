"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ClipboardList,
  Mail,
  MapPin,
  MessageSquareText,
  Phone,
  StickyNote,
  UserRound,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { formatRelativeTime } from "@/lib/format";
import { ApiError } from "@/lib/api";
import {
  formatMoney,
  getOrder,
  nextStatuses,
  orderStatusMeta,
  shortOrderId,
  sourceLabel,
  updateOrderStatus,
  type OrderDetail as OrderDetailData,
  type OrderStatus,
} from "./api";

interface Props {
  orderId: string;
  /** Called after a successful status change so the list can refresh. */
  onChanged?: () => void;
}

export function OrderDetail({ orderId, onChanged }: Props) {
  const query = useQuery({
    queryKey: ["order", orderId],
    queryFn: () => getOrder(orderId),
    staleTime: 10_000,
  });

  if (query.isPending) return <DetailSkeleton />;
  if (query.isError) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 py-10 text-center">
        <p className="text-sm text-muted-foreground">
          Couldn&apos;t load this order.
        </p>
        <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
          Try again
        </Button>
      </div>
    );
  }
  return <DetailBody data={query.data} onChanged={onChanged} />;
}

function DetailSkeleton() {
  return (
    <div className="flex flex-col gap-4">
      <Skeleton className="h-6 w-40" />
      <Skeleton className="h-4 w-24" />
      <Skeleton className="h-28 w-full" />
      <Skeleton className="h-20 w-full" />
    </div>
  );
}

function DetailBody({
  data,
  onChanged,
}: {
  data: OrderDetailData;
  onChanged?: () => void;
}) {
  const queryClient = useQueryClient();
  const status = orderStatusMeta(data.status);

  const mutation = useMutation({
    mutationFn: (next: OrderStatus) => updateOrderStatus(data.id, next),
    onSuccess: (updated) => {
      queryClient.setQueryData(["order", data.id], updated);
      void queryClient.invalidateQueries({ queryKey: ["orders"] });
      onChanged?.();
    },
  });

  const contact = data.customer;
  const hasContact =
    contact.name || contact.phone || contact.email || contact.address;

  return (
    <div className="flex flex-col gap-5">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h3 className="font-mono text-sm font-semibold" title={data.id}>
              {shortOrderId(data.id)}
            </h3>
            <Badge variant={status.tone}>{status.label}</Badge>
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {sourceLabel(data.source)}
            {data.externalId ? ` · ${data.externalId}` : ""} ·{" "}
            {data.createdAt ? formatRelativeTime(data.createdAt) : "—"}
          </p>
        </div>
        <div className="text-right">
          <div className="text-lg font-semibold">
            {formatMoney(data.total, data.currency)}
          </div>
          <div className="text-xs text-muted-foreground">
            {data.items.length} item{data.items.length === 1 ? "" : "s"}
          </div>
        </div>
      </div>

      {/* Status actions */}
      <section className="rounded-lg border border-border bg-muted/30 p-3">
        <h4 className="mb-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          Change status
        </h4>
        <div className="flex flex-wrap gap-2">
          {nextStatuses(data.status).map((s) => {
            const meta = orderStatusMeta(s);
            return (
              <Button
                key={s}
                variant="outline"
                size="sm"
                disabled={mutation.isPending}
                onClick={() => mutation.mutate(s)}
              >
                {meta.label}
              </Button>
            );
          })}
        </div>
        {mutation.isError ? (
          <p className="mt-2 text-xs text-destructive">
            {mutation.error instanceof ApiError
              ? mutation.error.message
              : "Couldn't update the status."}
          </p>
        ) : null}
      </section>

      {/* Items */}
      <section>
        <h4 className="mb-2 flex items-center gap-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          <ClipboardList className="size-3.5" aria-hidden />
          Items
        </h4>
        <div className="overflow-x-auto rounded-lg border border-border">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted-foreground">
                <th className="px-3 py-2 font-medium">Product</th>
                <th className="px-3 py-2 text-right font-medium">Qty</th>
                <th className="px-3 py-2 text-right font-medium">Unit</th>
              </tr>
            </thead>
            <tbody>
              {data.items.length === 0 ? (
                <tr>
                  <td
                    colSpan={3}
                    className="px-3 py-4 text-center text-muted-foreground"
                  >
                    No line items recorded.
                  </td>
                </tr>
              ) : (
                data.items.map((item, i) => {
                  const opts = Object.entries(item.optionValues);
                  return (
                    <tr
                      key={`${item.variantId ?? item.name}-${i}`}
                      className="border-b border-border last:border-0 align-top"
                    >
                      <td className="px-3 py-2">
                        <div className="font-medium">{item.name}</div>
                        {opts.length > 0 ? (
                          <div className="mt-0.5 text-xs text-muted-foreground">
                            {opts.map(([k, v]) => `${k}: ${v}`).join(" · ")}
                          </div>
                        ) : null}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">
                        {item.qty}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">
                        {item.unitPrice
                          ? formatMoney(item.unitPrice, data.currency)
                          : "—"}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
            <tfoot>
              <tr className="border-t border-border font-medium">
                <td className="px-3 py-2" colSpan={2}>
                  Total
                </td>
                <td className="px-3 py-2 text-right tabular-nums">
                  {formatMoney(data.total, data.currency)}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
      </section>

      {/* Contact + address */}
      <section>
        <h4 className="mb-2 flex items-center gap-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          <UserRound className="size-3.5" aria-hidden />
          Customer
        </h4>
        {hasContact ? (
          <dl className="grid grid-cols-1 gap-2 text-sm sm:grid-cols-2">
            <Field label="Name" value={contact.name} />
            <Field
              label="Phone"
              value={contact.phone}
              icon={<Phone className="size-3.5" aria-hidden />}
            />
            <Field
              label="Email"
              value={contact.email}
              icon={<Mail className="size-3.5" aria-hidden />}
            />
            <Field
              label="Address"
              value={contact.address}
              icon={<MapPin className="size-3.5" aria-hidden />}
            />
            {contact.comment ? (
              <div className="sm:col-span-2">
                <dt className="flex items-center gap-1 text-xs text-muted-foreground">
                  <StickyNote className="size-3.5" aria-hidden />
                  Comment
                </dt>
                <dd className="break-words">{contact.comment}</dd>
              </div>
            ) : null}
          </dl>
        ) : (
          <p className="text-sm text-muted-foreground">
            No customer contact was captured for this order.
          </p>
        )}
        {data.conversationId ? (
          <a
            href={`/conversations?id=${encodeURIComponent(data.conversationId)}`}
            className="mt-2 inline-flex items-center gap-1.5 text-xs font-medium text-primary hover:underline"
          >
            <MessageSquareText className="size-3.5" aria-hidden />
            View originating conversation
          </a>
        ) : null}
      </section>

      {/* Event timeline */}
      <section>
        <h4 className="mb-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          Timeline
        </h4>
        <Timeline data={data} />
      </section>
    </div>
  );
}

function Field({
  label,
  value,
  icon,
}: {
  label: string;
  value: string | null;
  icon?: React.ReactNode;
}) {
  return (
    <div>
      <dt className="flex items-center gap-1 text-xs text-muted-foreground">
        {icon}
        {label}
      </dt>
      <dd className="break-words">{value || "—"}</dd>
    </div>
  );
}

function Timeline({ data }: { data: OrderDetailData }) {
  const created = data.createdAt;
  return (
    <ol className="flex flex-col gap-3 border-l border-border pl-4">
      {data.events.length === 0 ? (
        <li className="relative text-sm">
          <Dot />
          <span className="text-muted-foreground">
            Order placed
            {created ? ` · ${formatRelativeTime(created)}` : ""}
          </span>
        </li>
      ) : (
        data.events.map((e) => (
          <li key={e.id} className="relative text-sm">
            <Dot />
            <div>
              {e.type === "status_change" && e.from && e.to ? (
                <span>
                  Status <strong>{orderStatusMeta(e.from).label}</strong> →{" "}
                  <strong>{orderStatusMeta(e.to).label}</strong>
                </span>
              ) : (
                <span className="capitalize">{e.type.replace(/_/g, " ")}</span>
              )}
              <div className="text-xs text-muted-foreground">
                {e.byRole ? `by ${e.byRole}` : ""}
                {e.byRole && e.createdAt ? " · " : ""}
                {e.createdAt ? formatRelativeTime(e.createdAt) : ""}
              </div>
            </div>
          </li>
        ))
      )}
    </ol>
  );
}

function Dot() {
  return (
    <span
      className="absolute top-1 -left-[1.30rem] size-2 rounded-full bg-border ring-2 ring-card"
      aria-hidden
    />
  );
}
