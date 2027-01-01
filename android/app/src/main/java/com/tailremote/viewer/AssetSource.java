package com.tailremote.viewer;

/**
 * Supplies embedded web viewer assets to {@link ProxyServer}. Kept as a small
 * interface so the proxy can be exercised on a plain JVM without Android.
 */
public interface AssetSource {
    /**
     * @param name asset path relative to the web root, without a leading slash
     * @return file bytes, or {@code null} when the asset does not exist
     */
    byte[] read(String name);
}
