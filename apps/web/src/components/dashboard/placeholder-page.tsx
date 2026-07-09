import * as React from "react";
import { CalendarClock } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

interface PlaceholderPageProps {
  title: string;
  description: string;
  /** Build-order week from SPEC §10 / §11.6. */
  week: number;
  /** What ships with this page, so the placeholder is informative. */
  ships: string[];
  children?: React.ReactNode;
}

export function PlaceholderPage({
  title,
  description,
  week,
  ships,
  children,
}: PlaceholderPageProps) {
  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
        <p className="mt-1 text-sm text-muted-foreground">{description}</p>
      </div>
      <Card className="max-w-2xl">
        <CardHeader>
          <Badge variant="secondary" className="mb-1">
            <CalendarClock className="size-3" aria-hidden />
            Arrives in week {week}
          </Badge>
          <CardTitle className="text-base">
            This page is on the build plan
          </CardTitle>
          <CardDescription>
            Shipping in week {week} of the roadmap. It will include:
          </CardDescription>
        </CardHeader>
        <CardContent>
          <ul className="flex list-disc flex-col gap-1.5 pl-5 text-sm text-muted-foreground marker:text-border">
            {ships.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
          {children}
        </CardContent>
      </Card>
    </div>
  );
}
