package com.tailremote.viewer;

import java.util.Locale;

/**
 * Pure-Java decision policy for the connect watcher.
 *
 * <p>The watcher exclusively owns authentication rejection and timeout
 * detection; the remote first-frame bridge decides when the login screen may
 * be hidden. A host rejects an invalid or missing session cookie with
 * 401/403/429 on {@code /api/status}. Because a wrong access code returns a
 * 302 to {@code /} without a Set-Cookie header, the watcher must still probe
 * {@code /api/status} without a cookie after a short grace period so a bad
 * code fails fast instead of waiting for the 30-second timeout.
 */
public final class ConnectWatchPolicy {
    /** Wait for the /t/&lt;code&gt; login navigation before probing without a cookie. */
    public static final long NO_COOKIE_GRACE_MS = 2000L;
    public static final int REQUIRED_AUTH_REJECTIONS = 2;
    public static final long AUTH_REJECTION_MIN_ELAPSED_MS = 2500L;
    public static final long TIMEOUT_MS = ViewerConfig.CONNECT_TIMEOUT_SECONDS * 1000L;

    public enum Decision {
        WAIT,
        AUTH_REJECTED,
        TIMEOUT
    }

    private int consecutiveAuthRejected;

    /** False while the login navigation is still within its grace period. */
    public boolean shouldQueryStatus(long elapsedMs, boolean hasCookie) {
        return hasCookie || elapsedMs >= NO_COOKIE_GRACE_MS;
    }

    /**
     * Records the latest probe result. Only a consecutive streak of
     * 401/403/429 responses counts as authentication rejection: any other
     * outcome (200, 5xx, or a network/connection failure represented by
     * {@code 0}) breaks the streak, so 401 → network error → 401 or
     * 401 → 502 → 401 never falsely fails authentication and still ends in
     * the timeout path when the host stays unreachable.
     */
    public Decision observe(long elapsedMs, boolean queried, int httpStatus) {
        if (queried) {
            if (isAuthRejectedStatus(httpStatus)) {
                consecutiveAuthRejected++;
            } else {
                consecutiveAuthRejected = 0;
            }
        }
        if (consecutiveAuthRejected >= REQUIRED_AUTH_REJECTIONS
                && elapsedMs >= AUTH_REJECTION_MIN_ELAPSED_MS) {
            return Decision.AUTH_REJECTED;
        }
        if (elapsedMs >= TIMEOUT_MS) return Decision.TIMEOUT;
        return Decision.WAIT;
    }

    public static boolean isAuthRejectedStatus(int status) {
        return status == 401 || status == 403 || status == 429;
    }

    public int consecutiveAuthRejected() {
        return consecutiveAuthRejected;
    }

    public void reset() {
        consecutiveAuthRejected = 0;
    }

    /** Formats the progress seconds label without relying on platform locale. */
    public static String formatElapsedSeconds(double seconds) {
        return String.format(Locale.US, "%.1f", seconds);
    }
}
