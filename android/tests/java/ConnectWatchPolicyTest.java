import com.tailremote.viewer.ConnectWatchPolicy;

/** Regression tests for the connect watcher auth/timeout policy (P1-1). */
public final class ConnectWatchPolicyTest {
    public static void main(String[] args) {
        testCookieGrace();
        testWrongCodeWithoutCookieRejected();
        testOtherAuthStatuses();
        testNetworkErrorsDoNotLookLikeAuthRejection();
        testNonAuthStatusesBreakRejectionStreak();
        testSuccessResetsAuthRejectionCounter();
        testTimeout();
        System.out.println("ConnectWatchPolicyTest: all checks passed");
    }

    private static void testCookieGrace() {
        ConnectWatchPolicy policy = new ConnectWatchPolicy();
        check(!policy.shouldQueryStatus(0, false), "no cookie: wait at 0ms");
        check(!policy.shouldQueryStatus(1999, false), "no cookie: wait before grace");
        check(policy.shouldQueryStatus(2000, false), "no cookie: query at grace");
        check(policy.shouldQueryStatus(0, true), "with cookie: query immediately");
    }

    private static void testWrongCodeWithoutCookieRejected() {
        // Wrong HORIMED: /t/HORIMED redirects 302 without cookie, then
        // /api/status without cookie returns 401. Must reject near ~2.5s,
        // not wait for the 30s timeout.
        ConnectWatchPolicy policy = new ConnectWatchPolicy();
        check(policy.observe(0, false, 0) == ConnectWatchPolicy.Decision.WAIT, "t=0 wait");
        check(policy.observe(1999, false, 0) == ConnectWatchPolicy.Decision.WAIT, "pre-grace wait");
        check(policy.shouldQueryStatus(2000, false), "probe at 2000ms without cookie");
        check(policy.observe(2000, true, 401) == ConnectWatchPolicy.Decision.WAIT,
                "first 401 counts one rejection");
        check(policy.consecutiveAuthRejected() == 1, "one rejection recorded");
        ConnectWatchPolicy.Decision decision = policy.observe(2500, true, 401);
        check(decision == ConnectWatchPolicy.Decision.AUTH_REJECTED,
                "second no-cookie 401 rejects at 2500ms");
    }

    private static void testOtherAuthStatuses() {
        for (int status : new int[]{401, 403, 429}) {
            ConnectWatchPolicy policy = new ConnectWatchPolicy();
            check(policy.observe(2000, true, status) == ConnectWatchPolicy.Decision.WAIT,
                    "first " + status + " still wait");
            check(policy.observe(2500, true, status) == ConnectWatchPolicy.Decision.AUTH_REJECTED,
                    "second " + status + " rejects");
        }
    }

    private static void testNetworkErrorsDoNotLookLikeAuthRejection() {
        ConnectWatchPolicy policy = new ConnectWatchPolicy();
        for (int i = 0; i < 10; i++) {
            ConnectWatchPolicy.Decision decision = policy.observe(2000 + i * 500L, true, 0);
            check(decision == ConnectWatchPolicy.Decision.WAIT, "status 0 never auth-rejects");
        }
        ConnectWatchPolicy.Decision serverError = policy.observe(7000, true, 502);
        check(serverError == ConnectWatchPolicy.Decision.WAIT, "502 is not an auth rejection");
        check(policy.consecutiveAuthRejected() == 0, "network errors keep count at zero");
        ConnectWatchPolicy after401 = new ConnectWatchPolicy();
        after401.observe(2000, true, 401);
        check(after401.observe(2500, true, 0) == ConnectWatchPolicy.Decision.WAIT
                && after401.consecutiveAuthRejected() == 0, "status 0 clears prior 401");
        check(after401.observe(30000, false, 0) == ConnectWatchPolicy.Decision.TIMEOUT,
                "unreachable host still times out after streak reset");
    }

    private static void testNonAuthStatusesBreakRejectionStreak() {
        // 401 -> network error (0) -> 401 must stay WAIT: only consecutive
        // auth rejections count.
        ConnectWatchPolicy policy = new ConnectWatchPolicy();
        check(policy.observe(2000, true, 401) == ConnectWatchPolicy.Decision.WAIT, "401 first");
        check(policy.observe(2500, true, 0) == ConnectWatchPolicy.Decision.WAIT, "network error breaks streak");
        check(policy.consecutiveAuthRejected() == 0, "0 reset auth counter");
        check(policy.observe(3000, true, 401) == ConnectWatchPolicy.Decision.WAIT,
                "401 after network error is only one rejection");
        check(policy.consecutiveAuthRejected() == 1, "counter is one after 401->0->401");

        // 401 -> 502 -> 401 must also stay WAIT.
        ConnectWatchPolicy gateway = new ConnectWatchPolicy();
        check(gateway.observe(2000, true, 401) == ConnectWatchPolicy.Decision.WAIT, "401 first b");
        check(gateway.observe(2500, true, 502) == ConnectWatchPolicy.Decision.WAIT, "502 breaks streak");
        check(gateway.consecutiveAuthRejected() == 0, "502 reset auth counter");
        check(gateway.observe(3000, true, 401) == ConnectWatchPolicy.Decision.WAIT,
                "401 after 502 is only one rejection");
        check(gateway.observe(3500, true, 401) == ConnectWatchPolicy.Decision.AUTH_REJECTED,
                "only consecutive 401s reject");
    }

    private static void testSuccessResetsAuthRejectionCounter() {
        ConnectWatchPolicy policy = new ConnectWatchPolicy();
        check(policy.observe(2000, true, 401) == ConnectWatchPolicy.Decision.WAIT, "one 401");
        check(policy.observe(2500, true, 200) == ConnectWatchPolicy.Decision.WAIT, "200 resets");
        check(policy.consecutiveAuthRejected() == 0, "counter reset after 200");
        check(policy.observe(3000, true, 401) == ConnectWatchPolicy.Decision.WAIT,
                "one 401 after reset does not reject");
        check(policy.observe(3500, true, 401) == ConnectWatchPolicy.Decision.AUTH_REJECTED,
                "second consecutive 401 rejects");
    }

    private static void testTimeout() {
        ConnectWatchPolicy policy = new ConnectWatchPolicy();
        check(policy.observe(29999, false, 0) == ConnectWatchPolicy.Decision.WAIT, "just before timeout");
        check(policy.observe(30000, false, 0) == ConnectWatchPolicy.Decision.TIMEOUT, "timeout at 30s");
        ConnectWatchPolicy healthy = new ConnectWatchPolicy();
        check(healthy.observe(30000, true, 200) == ConnectWatchPolicy.Decision.TIMEOUT,
                "no first frame before 30s still times out");
    }

    private static void check(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
    }
}
