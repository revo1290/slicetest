# Oracle Database assessment

Issue [#15](https://github.com/revo1290/slicetest/issues/15) asks whether Oracle should become a database engine. Defer it. The SQL Server change uses capabilities we can test across versions. Oracle would need a separate experiment on cloning, resetting and worker isolation before we can make the same promise.

- Oracle publishes [an Oracle AI Database Free container](https://www.oracle.com/database/free/get-started/). Its [resource limits](https://docs.oracle.com/en/database/oracle/oracle-database/26/xeinl/licensing-restrictions.html) include 2 CPU cores, 2 GB of database RAM and 12 GB of user data. Oracle's [FAQ](https://www.oracle.com/jp/database/free/faq/) says Free receives no security patches. The [Oracle Free License](https://www.oracle.com/downloads/licenses/oracle-free-license.html) states the conditions for use and redistribution, including retaining the license when redistributing unmodified programs.
- Oracle's [node-oracledb](https://node-oracledb.readthedocs.io/en/latest/user_guide/installation.html#supported-oracle-database-versions) supports Oracle Database 12.1 and later in Thin mode without Oracle Client libraries. Start with Thin mode against a test database the project provides, then evaluate a container path. Testcontainers already offers [an optional Oracle Free module](https://testcontainers.com/modules/oracle-free/).
- As a container size reference, Docker Hub reports 854 MB on amd64 and 715 MB on arm64 for [23.26.4-slim](https://hub.docker.com/v2/repositories/gvenzl/oracle-free/tags/23.26.4-slim), and 1,333 MB and 1,217 MB respectively for [23.26.4-slim-faststart](https://hub.docker.com/v2/repositories/gvenzl/oracle-free/tags/23.26.4-slim-faststart), rounded to decimal MB. These are registry sizes of the community images. The [maintainer explains](https://github.com/gvenzl/oci-oracle-free/blob/main/ImageDetails.md#fast-start-image-flavor--faststart) that the faststart image contains pre-expanded database files. The official image size was not measured.

## Startup measurement

The [GitHub Actions run](https://github.com/revo1290/slicetest/actions/runs/48323018013) timed one fresh container per tag on an x86-64 Ubuntu runner. Pull time and readiness were measured separately. Readiness means the first successful image health check, sampled every two seconds.

| Community image | Pull | Container to ready |
|---|---:|---:|
| `23.26.4-slim` | 12 s | 23 s |
| `23.26.4-slim-faststart` | 23 s | 34 s |

These are single observations from one runner. A future implementation spike should repeat the measurements on clean and warm runners. It should also verify isolation across at least two workers, reset with foreign keys and generated IDs, and that standard user and catalog permissions work without a shared database administrator login for app requests.
