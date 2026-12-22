"use client";

/**
 * 破壊的操作（停止／解除／キャンセル／却下等）向けの確認モーダル。
 * window.confirm はブラウザ既定のスタイルで文言が読みにくく、テストもしづらいため使わない。
 * 元は admin/_components/ConfirmModal.tsx（focus trap・Esc・error 表示付き）だったものを
 * 依頼者・業者ページでも再利用できるよう components/kdz/ に移動した共通部品（r8-fix-frontend）。
 * 依頼者・業者ページの明朝・角丸0・.btn 語彙のテーマとも噛み合うよう、装飾は Ui.tsx の
 * トークン（btnPrimary/btnSecondary/btnDanger/inputBase/Notice）に委ねている。
 */

import { useEffect, useRef, useState } from "react";
import { isReasonMissing, isTypedNameMatch } from "@/lib/confirm-input";
import { Notice, btnDanger, btnPrimary, btnSecondary, inputBase } from "@/components/kdz/Ui";

/** dialog 内でフォーカス移動可能な要素（disabled は除く）を集める共通セレクタ。 */
const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function ConfirmModal({
  title,
  message,
  emphasis,
  confirmLabel,
  cancelLabel = "キャンセル",
  danger = false,
  withReason = false,
  reasonLabel = "理由（任意）",
  reasonRequired = false,
  withPassword = false,
  passwordLabel = "パスワード",
  typedMatch,
  error = null,
  busy = false,
  onCancel,
  onConfirm,
}: {
  title: string;
  message: string;
  /** 金額など、取り違えを防ぎたい値を大きく示す任意行（入札の最終確認で桁を見せる用途）。 */
  emphasis?: string;
  confirmLabel: string;
  cancelLabel?: string;
  /** true の場合、確定ボタンを btnDanger（停止・却下・キャンセルなど不可逆寄りの操作向け）にする。 */
  danger?: boolean;
  /** true の場合、理由欄を表示し onConfirm に渡す。 */
  withReason?: boolean;
  reasonLabel?: string;
  /** true かつ withReason の場合、理由が空だと確定ボタンを disabled にしヒントを表示する（却下理由必須フロー用）。 */
  reasonRequired?: boolean;
  /** true の場合、パスワード欄を表示し、入力が空だと確定ボタンを disabled にする（不可逆操作の再認証用。r8-review H-4）。 */
  withPassword?: boolean;
  passwordLabel?: string;
  /**
   * 指定すると、取り違え防止のため expected（メールアドレス・社名）をそのまま入力させる1行欄を出し、
   * 一致するまで確定ボタンを disabled にする（理由欄は出さない。R3-02）。入力値は onConfirm の第1引数に渡る。
   */
  typedMatch?: { expected: string; inputLabel: string; placeholder?: string; mismatchHint?: string };
  /** 操作失敗時のエラーメッセージ。渡された場合、モーダル内にも表示する。 */
  error?: string | null;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: (reason: string | null, password?: string) => void;
}) {
  const [reason, setReason] = useState("");
  const [password, setPassword] = useState("");
  const reasonMissing = isReasonMissing(withReason && !typedMatch, reasonRequired, reason);
  const typedMismatch = typedMatch ? !isTypedNameMatch(reason, typedMatch.expected) : false;
  const passwordMissing = withPassword && password === "";
  /** 理由欄の上限。管理系エンドポイントの理由フィールドは概ね max_length=500（backend
   *  schemas_katadzuke.py）のため、超過して 422 になるより先にクライアント側で防ぐ。 */
  const REASON_MAX_LENGTH = 500;
  /** パスワード欄の上限。signup/login と同じ max_length=128（backend schemas_katadzuke.py）。 */
  const PASSWORD_MAX_LENGTH = 128;

  function submit() {
    if (busy || reasonMissing || passwordMissing || typedMismatch) return;
    onConfirm(withReason || typedMatch ? reason.trim() || null : null, withPassword ? password : undefined);
  }

  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  // Esc/背景クリックのイベントリスナーはマウント時に一度だけ登録するため、busy の最新値を
  // 参照するには ref を使う（state を直接閉じ込めると初回マウント時点の値で固定されてしまう）。
  const busyRef = useRef(busy);
  useEffect(() => {
    busyRef.current = busy;
  }, [busy]);

  // マウント時: 開いた直前の要素を退避し、最初の操作可能要素（キャンセル）へフォーカスを移す。
  // アンマウント時: 退避しておいた要素へフォーカスを戻す（破壊的操作モーダルなので誤操作を防ぐため
  // 既定フォーカスは確定ボタンではなくキャンセルにする）。
  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null;
    cancelBtnRef.current?.focus();
    return () => {
      previouslyFocused?.focus();
    };
  }, []);

  // 失敗の表示が出たら「キャンセル」へフォーカスを戻す（実行中は両ボタンが disabled になりフォーカスが外れる）。
  useEffect(() => {
    if (error && !busy) cancelBtnRef.current?.focus();
  }, [error, busy]);

  // Esc で閉じる・Tab/Shift+Tab をダイアログ内に循環させる簡易フォーカストラップ。
  // busy 中（送信処理の最中）は Esc での取消を無効化する（r8-fix-frontend4 L-1: in-flight の
  // 結果表示が行き場を失う退会モーダル等の回帰防止）。Tab トラップ自体は busy 中も維持する。
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        if (busyRef.current) return;
        onCancel();
        return;
      }
      if (e.key !== "Tab" || !dialogRef.current) return;
      const focusable = Array.from(dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="kdzConfirmModalTitle"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={() => {
        // busy 中（送信処理の最中）は背景クリックでの取消を無効化する（r8-fix-frontend4 L-1）。
        if (busy) return;
        onCancel();
      }}
    >
      <div
        ref={dialogRef}
        className="w-full max-w-md rounded-kdz border border-kdz-line bg-[var(--white)] p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="kdzConfirmModalTitle" className="font-bold text-kdz-ink">
          {title}
        </h2>
        {emphasis ? (
          <p className="mt-3 text-2xl font-bold tabular-nums text-kdz-ink" data-testid="confirm-emphasis">
            {emphasis}
          </p>
        ) : null}
        <p className="mt-2 text-[15px] leading-relaxed text-kdz-body">{message}</p>
        {error ? (
          <div className="mt-3">
            <Notice tone="error">{error}</Notice>
          </div>
        ) : null}
        {typedMatch ? (
          <div className="mt-3">
            <label className="text-[15px] text-kdz-bodysoft" htmlFor="kdzConfirmModalTyped">
              {typedMatch.inputLabel}
            </label>
            <input
              id="kdzConfirmModalTyped"
              type="text"
              autoComplete="off"
              spellCheck={false}
              maxLength={REASON_MAX_LENGTH}
              className={`${inputBase} mt-1`}
              placeholder={typedMatch.placeholder}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  submit();
                }
              }}
            />
            {typedMismatch && reason.trim() !== "" ? (
              <p className="mt-1 text-[15px] text-kdz-danger">{typedMatch.mismatchHint ?? "入力が一致していません"}</p>
            ) : null}
          </div>
        ) : null}
        {withReason && !typedMatch ? (
          <div className="mt-3">
            <label className="text-[15px] text-kdz-bodysoft" htmlFor="kdzConfirmModalReason">
              {reasonLabel}
            </label>
            <textarea
              id="kdzConfirmModalReason"
              className={`${inputBase} mt-1`}
              rows={2}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={REASON_MAX_LENGTH}
            />
            <p className="mt-1 text-[15px] text-kdz-bodysoft">
              個人情報や誹謗中傷は記載しないでください（残り{REASON_MAX_LENGTH - reason.length}文字）
            </p>
            {reasonMissing ? (
              <p className="mt-1 text-[15px] text-kdz-danger">理由を入力してください</p>
            ) : null}
          </div>
        ) : null}
        {withPassword ? (
          <div className="mt-3">
            <label className="text-[15px] text-kdz-bodysoft" htmlFor="kdzConfirmModalPassword">
              {passwordLabel}
            </label>
            <input
              id="kdzConfirmModalPassword"
              type="password"
              autoComplete="current-password"
              maxLength={PASSWORD_MAX_LENGTH}
              className={`${inputBase} mt-1`}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              onKeyDown={(e) => {
                // Enter で確定（IME変換確定時の Enter は誤送信を招くため isComposing 中は除外）。
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  submit();
                }
              }}
            />
            {passwordMissing ? (
              <p className="mt-1 text-[15px] text-kdz-danger">パスワードを入力してください</p>
            ) : null}
          </div>
        ) : null}
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" ref={cancelBtnRef} className={btnSecondary} onClick={onCancel} disabled={busy}>
            {cancelLabel}
          </button>
          <button
            type="button"
            className={danger ? btnDanger : btnPrimary}
            onClick={submit}
            disabled={busy || reasonMissing || passwordMissing || typedMismatch}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
