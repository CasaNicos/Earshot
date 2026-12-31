plugins {
    id("com.android.application")
}

val defaultServer = (project.findProperty("earshot.defaultServer") as String?) ?: ""

android {
    namespace = "app.earshot.android"
    compileSdk {
        version = release(37) { minorApiLevel = 2 }
    }

    buildToolsVersion = "37.0.0"

    defaultConfig {
        applicationId = "app.earshot.android"
        minSdk = 26
        targetSdk = 37
        versionCode = 1
        versionName = "0.1.0"
        buildConfigField("String", "DEFAULT_SERVER", "\"$defaultServer\"")
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    buildFeatures {
        buildConfig = true
    }

    buildTypes {
        debug {
            // signed with the stock Android debug key that the build makes for itself
        }
        release {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    lint {
        abortOnError = false
        checkReleaseBuilds = false
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.20.0")
    implementation("androidx.activity:activity-ktx:1.13.1")
    implementation("androidx.media:media:1.8.0")
    implementation("androidx.webkit:webkit:1.18.0")

    androidTestImplementation("androidx.test.ext:junit:1.3.0")
    androidTestImplementation("androidx.test:runner:1.7.0")
}
