"use client";

import { useEffect } from "react";
import { SessionProvider } from "next-auth/react";

import { retryPendingPhotoWipe } from "@/lib/create-photo-idb";

export function Providers({ children }: { children: React.ReactNode }) {
  // 前のログアウトで消しきれなかった写真があれば、どのページからでも消し直す。
  useEffect(() => retryPendingPhotoWipe(), []);
  return <SessionProvider>{children}</SessionProvider>;
}
