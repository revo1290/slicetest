# ASP.NET Core with EF Core on SQL Server, and the compose file such a project keeps for its database.
dotnet new web -o . -n Shop --no-https --force >/dev/null
dotnet new tool-manifest --force >/dev/null
dotnet tool install dotnet-ef --version "$(dotnet --version | cut -d. -f1).*" >/dev/null
dotnet add package Microsoft.EntityFrameworkCore.SqlServer --version "$(dotnet --version | cut -d. -f1).*" >/dev/null
dotnet add package Microsoft.EntityFrameworkCore.Design --version "$(dotnet --version | cut -d. -f1).*" >/dev/null
cat > appsettings.json <<'E'
{ "ConnectionStrings": { "Shop": "Server=localhost,1433;Database=shop;User Id=sa;Password=Shop_Passw0rd;TrustServerCertificate=True" } }
E
cat > Program.cs <<'E'
using Microsoft.EntityFrameworkCore;

var builder = WebApplication.CreateBuilder(args);
builder.Services.AddDbContext<ShopDb>(o => o.UseSqlServer(builder.Configuration.GetConnectionString("Shop")));
var app = builder.Build();
app.MapGet("/", () => "ok");
app.MapGet("/items", (ShopDb db) => db.Items.OrderBy(i => i.Id).ToListAsync());
app.MapPost("/items", async (ShopDb db, Item item) => { db.Items.Add(item); await db.SaveChangesAsync(); return Results.Created($"/items/{item.Id}", item); });
app.Run();

public class Item { public int Id { get; set; } public required string Name { get; set; } }
public class ShopDb(DbContextOptions<ShopDb> options) : DbContext(options) { public DbSet<Item> Items => Set<Item>(); }
E
cat > compose.yaml <<'E'
services:
  db:
    image: mcr.microsoft.com/mssql/server:2025-latest
    environment:
      ACCEPT_EULA: "Y"
      MSSQL_SA_PASSWORD: Shop_Passw0rd
    ports: ["1433:1433"]
E
dotnet build -v q >/dev/null
dotnet ef migrations add Init >/dev/null
# What the note `slicetest init` writes asks for.
npm init -y >/dev/null
npm i --silent --no-audit --no-fund -D mssql @testcontainers/mssqlserver
