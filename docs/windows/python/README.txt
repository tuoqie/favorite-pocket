Python and native-library notices
=================================

This directory supplements the application's main third-party notice set.  It
covers the exact CPython 3.13.7 embeddable runtime, its native libraries,
Microsoft Visual C++ runtime files, and native code found inside Python wheels.

Start with:

  PYTHON-3.13.7-EMBEDDABLE-LICENSE.txt
  PYTHON-NATIVE-COMPONENTS-NOTICE.txt
  NATIVE-WHEEL-SUPPLEMENT.txt
  MICROSOFT-VC-RUNTIME-NOTICE.txt

The remaining files are the corresponding upstream license or copyright
texts.  OPENSSL-3.0.16-LICENSE.txt applies to CPython's libcrypto/libssl DLLs.
OPENSSL-4.1.1-LICENSE.txt applies to the statically linked OpenSSL in the
cryptography 51.0.1 wheel.

RUST-STATIC-DEPENDENCIES-STATUS.txt records a known verification boundary.  It
must not be read as a claim that a complete final-link Rust attribution report
has been generated.

These materials do not cover FFmpeg.  FFmpeg is documented separately.

