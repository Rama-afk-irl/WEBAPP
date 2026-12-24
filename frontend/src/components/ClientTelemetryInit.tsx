"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";
import { installCrashHandlers, setLogContext } from "@/utils/logger";

export function ClientTelemetryInit() {
  const pathname = usePathname();

  useEffect(() => {
    installCrashHandlers();
  }, []);

  useEffect(() => {
    if (pathname) {
      setLogContext({ route: pathname });
    }
  }, [pathname]);

  return null;
}