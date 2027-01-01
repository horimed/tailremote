package com.tailremote.viewer;

import android.content.Context;
import android.util.AttributeSet;
import android.view.MotionEvent;
import android.webkit.WebView;

/**
 * WebView pinned to scroll position (0,0).
 *
 * <p>The web viewer renders the remote desktop inside a fixed full-screen stage
 * and performs its own explicit zoom/pan transform on the video element. The
 * Android WebView container must never pan, fling or over-scroll the whole page
 * in response to touch drags, otherwise the entire viewer appears to move.
 * Touch events are still forwarded normally to the page (never consumed here)
 * so the web viewer's touch/wheel/mouse handlers receive them.
 */
public class ScrollLockedWebView extends WebView {
    public ScrollLockedWebView(Context context) {
        super(context);
        init();
    }

    public ScrollLockedWebView(Context context, AttributeSet attrs) {
        super(context, attrs);
        init();
    }

    public ScrollLockedWebView(Context context, AttributeSet attrs, int defStyleAttr) {
        super(context, attrs, defStyleAttr);
        init();
    }

    private void init() {
        setOverScrollMode(OVER_SCROLL_NEVER);
        setVerticalScrollBarEnabled(false);
        setHorizontalScrollBarEnabled(false);
        setVerticalFadingEdgeEnabled(false);
        setHorizontalFadingEdgeEnabled(false);
        setNestedScrollingEnabled(false);
        setScrollContainer(false);
    }

    @Override
    public boolean dispatchTouchEvent(MotionEvent event) {
        if (event != null && event.getActionMasked() == MotionEvent.ACTION_DOWN) {
            // Keep any ancestor from intercepting remote touch gestures, while
            // still passing every event to WebView/Chromium and the web JS.
            requestDisallowInterceptTouchEvent(true);
        }
        return super.dispatchTouchEvent(event);
    }

    @Override
    protected void onOverScrolled(int scrollX, int scrollY, boolean clampedX, boolean clampedY) {
        // Discard native over-scroll/pan offsets so the whole rendered page
        // stays pinned; the remote viewer owns all visual transforms.
        super.onOverScrolled(0, 0, true, true);
    }

    @Override
    public void scrollTo(int x, int y) {
        // The WebView container itself never scrolls. Inner scrollable UI
        // (for example a dialog panel) is handled by the page, not the WebView.
        if (x == 0 && y == 0) {
            super.scrollTo(0, 0);
        }
    }

    @Override
    public void computeScroll() {
        if (getScrollX() != 0 || getScrollY() != 0) {
            super.scrollTo(0, 0);
        }
        super.computeScroll();
    }
}
