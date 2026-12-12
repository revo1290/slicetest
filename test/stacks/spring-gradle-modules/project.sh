# Spring Boot applied by a convention plugin in build-logic/ to one of two modules, with the plugin aliased in the
# version catalog: the root build file doesn't mention Spring Boot, as in a larger multi-module build.
mkdir -p build-logic/src/main/kotlin gradle core/src/main/java/example/core boot/src/main/java/example/shop boot/src/main/resources migrations
cat > settings.gradle.kts <<'E'
pluginManagement { includeBuild("build-logic") }
rootProject.name = "shop"
include("core", "boot")
E
cat > build.gradle.kts <<'E'
plugins { id("conventions.java") apply false }
E
cat > gradle/libs.versions.toml <<'E'
[versions]
springBoot = "4.2.0"

[plugins]
spring-boot = { id = "org.springframework.boot", version.ref = "springBoot" }
E
cat > build-logic/settings.gradle.kts <<'E'
dependencyResolutionManagement {
  repositories { gradlePluginPortal(); mavenCentral() }
  versionCatalogs { create("libs") { from(files("../gradle/libs.versions.toml")) } }
}
E
cat > build-logic/build.gradle.kts <<'E'
plugins { `kotlin-dsl` }
dependencies { implementation("org.springframework.boot:spring-boot-gradle-plugin:4.2.0") }
E
cat > build-logic/src/main/kotlin/conventions.java.gradle.kts <<'E'
plugins { java }
repositories { mavenCentral() }
java { toolchain { languageVersion = JavaLanguageVersion.of(21) } }
E
cat > build-logic/src/main/kotlin/conventions.boot-application.gradle.kts <<'E'
plugins {
  id("conventions.java")
  id("org.springframework.boot")
}
E
cat > core/build.gradle.kts <<'E'
plugins { id("conventions.java") }
E
cat > core/src/main/java/example/core/Greeting.java <<'E'
package example.core;

public final class Greeting {
  public static String text() { return "ok"; }
}
E
cat > boot/build.gradle.kts <<'E'
plugins { id("conventions.boot-application") }
dependencies {
  implementation(project(":core"))
  implementation(platform(org.springframework.boot.gradle.plugin.SpringBootPlugin.BOM_COORDINATES))
  implementation("org.springframework.boot:spring-boot-starter-webmvc")
  implementation("org.springframework.boot:spring-boot-starter-jdbc")
  implementation("org.springframework.boot:spring-boot-starter-actuator")
  runtimeOnly("org.postgresql:postgresql")
}
E
cat > boot/src/main/java/example/shop/ShopApplication.java <<'E'
package example.shop;

import java.util.Map;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
@RestController
public class ShopApplication {
  private final JdbcTemplate jdbc;

  public ShopApplication(JdbcTemplate jdbc) { this.jdbc = jdbc; }

  public static void main(String[] args) { SpringApplication.run(ShopApplication.class, args); }

  @PostMapping("/items")
  ResponseEntity<Map<String, Object>> create(@RequestBody Map<String, Object> body) {
    Long id = jdbc.queryForObject("INSERT INTO items (name) VALUES (?) RETURNING id", Long.class, body.get("name"));
    return ResponseEntity.status(HttpStatus.CREATED).body(Map.of("id", id, "name", body.get("name")));
  }
}
E
echo 'management.endpoints.web.exposure.include=health' > boot/src/main/resources/application.properties
echo 'create table items (id serial primary key, name text not null);' > migrations/001_init.sql
