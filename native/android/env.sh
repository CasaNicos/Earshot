# Source this file before building or testing:   . native/android/env.sh
# Everything it points at lives under native/toolchain/, so nothing is written to
# ~/.gradle, ~/.android or the shell profile.
_earshot_here="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
export EARSHOT_TOOLCHAIN="$(cd "$_earshot_here/../toolchain" && pwd)"
export JAVA_HOME="$EARSHOT_TOOLCHAIN/jdk"
export ANDROID_HOME="$EARSHOT_TOOLCHAIN/sdk"
export ANDROID_SDK_ROOT="$ANDROID_HOME"
export ANDROID_USER_HOME="$EARSHOT_TOOLCHAIN/android-user"
export ANDROID_AVD_HOME="$EARSHOT_TOOLCHAIN/avd"
export ANDROID_EMULATOR_HOME="$ANDROID_USER_HOME"
export GRADLE_USER_HOME="$EARSHOT_TOOLCHAIN/gradle-home"
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$PATH"
unset _earshot_here

# adb keeps its key and server files under $HOME/.android whatever ANDROID_USER_HOME says,
# so give it a home inside the toolchain folder as well.
mkdir -p "$EARSHOT_TOOLCHAIN/android-user/adb-home"
adb() { HOME="$EARSHOT_TOOLCHAIN/android-user/adb-home" command adb "$@"; }
