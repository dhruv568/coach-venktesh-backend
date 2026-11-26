# OTP staging deployment

Use a private HTTPS staging service and a separate, empty PostgreSQL staging database. Keep access restricted to the tester through a device VPN or equivalent network policy supported by the phone. Use a stable HTTPS hostname with a trusted certificate. Leave the local database and status-viewer tunnel private.

## Build and release

From the backend folder, build the runtime and migration images separately:

    docker build --target migration -t coach-staging-migration .
    docker build --target runtime -t coach-staging-api .

On the approved host, connect the application and migration job to PostgreSQL over the private network with certificate verification. Create the limited runtime login coach_api before applying migrations because existing migrations grant rights to that role. Supply MIGRATION_DATABASE_URL to the one-off migration job with a separate staging schema owner. Run its default command once per release and require exit code zero before starting the API. Supply DATABASE_URL with the coach_api login and sslmode=verify-full to the runtime. Install the database CA if required. Keep staging data separate.

Use the host secret manager for DATABASE_URL and MYPROFUNNELS_SMS_API_KEY. Set SMS_PROVIDER=myprofunnels, MYPROFUNNELS_OTP_ID to the approved template ID, MYPROFUNNELS_OTP_LENGTH=6, MYPROFUNNELS_OTP_EXPIRY=5 and the documented MYPROFUNNELS_OTP_API_URL and MYPROFUNNELS_OTP_VERIFY_URL from .env.example. Set CORS_ALLOWED_ORIGINS to the exact approved HTTPS staging origin. Native Android requests do not require an Origin header. Leave gateway credentials and PAYMENT_PROVIDER unset. Limit ingress to authorized testers, rate-limit OTP traffic across numbers, and set an SMS usage limit with the provider before enabling tester access.

Configure the host readiness probe for /api/v1/health. From a tester-authorized network check for HTTP 200 and database up. Then run these PowerShell commands from the Flutter project:

    $origin = (Read-Host 'Approved staging HTTPS origin').TrimEnd('/')
    $uri = [uri]$origin
    if ($uri.Scheme -ne 'https' -or !$uri.Host -or $uri.UserInfo -or $uri.PathAndQuery -ne '/' -or $uri.Fragment) { throw 'Enter the HTTPS origin only' }
    $health = Invoke-RestMethod "$origin/api/v1/health"
    if ($health.database -ne 'up' -or $health.environment -ne 'production') { throw 'Check staging health and runtime configuration' }
    flutter build apk --debug --dart-define=USE_BACKEND_API=true --dart-define=ENABLE_DEMO_AUTH=false "--dart-define=API_BASE_URL=$origin/api/v1"

The internal test APK is build/app/outputs/flutter-apk/app-debug.apk. Install on the authorized tester device, tap Send SMS code once, manually enter the received code and confirm a protected profile request and logout. Check the provider delivery report if dispatch succeeds but the SMS never arrives. Record only timestamps and outcome. Remove tester access and stop the staging service when testing ends.
